"""Voice v8 (real calls 10 and 11): claims need a tool fact, no question for a filled
slot, short lines ride with the next, the call-back once, one caller turn one post,
the opener waits for Flux's final, no Telnyx backup voice beside Cartesia."""

import asyncio
import time
from pathlib import Path

from bot.config import Settings
from bot.otto_api import CallStart
from bot.pipeline import CallSession
from bot.style import FactBook, TurnShaper, question_goal


def shaper(facts: FactBook | None = None, **flags) -> TurnShaper:
    sh = TurnShaper(facts=facts or FactBook(), owner="Dale")
    sh.start_turn()
    for k, v in flags.items():
        setattr(sh, k, v)
    return sh


def say(sh: TurnShaper, text: str) -> str:
    return " ".join(sh.feed(text + " ") + sh.finish())


# -- fix 1: claims ----------------------------------------------------------------------------


CLAIMS = [
    "Calendar's wide open on my end.",
    "We've got plenty of openings this week.",
    "Dale's pretty free tomorrow.",
    "We're booked up this week.",
    "The service fee is pretty reasonable.",
    "We'll be there tomorrow morning.",
    "You're all booked for tomorrow.",
]


def test_no_claim_without_a_backing_fact_for_none_empty_or_timed_out_calendars():
    for calendar in (None, {"status": "pending", "message": "No calendar time can be offered."}, {"status": "pending", "message": "Nothing open then."}):
        facts = FactBook()
        if calendar is not None:
            facts.add_tool("check_availability", calendar)
        for claim in CLAIMS:
            if calendar and "Nothing open" in calendar["message"] and "booked up" in claim:
                continue  # "booked up" is backed by an empty look
            sh = shaper(facts, callback_line="Dale will call you to set up the visit.")
            out = say(sh, f"Okay. {claim} What's the address?")
            assert claim.split()[0] not in out or claim not in out, (calendar, claim, out)
            assert any(r.startswith("fact_") for r in sh.rules), (claim, sh.rules)
            assert sh.dropped  # logged, so the lexicon can grow


def test_a_dropped_claim_falls_back_to_the_callback_with_the_reason_once():
    sh = shaper(callback_line="Dale will call you to set up the visit.")
    out = say(sh, "Calendar's wide open on my end, so no worries there.")
    assert "wide open" not in out and "Dale will call you to set up the visit." in out
    assert sh.rules.get("claim_fallback_callback") == 1
    sh.start_turn()
    sh.callback_line = "Dale will call you to set up the visit."
    out = say(sh, "Calendar's wide open. And Dale will call you back to set it up.")
    assert out.count("call you") == 0  # said once a call already


def test_claims_backed_by_a_lookup_stand():
    facts = FactBook()
    facts.add_tool("check_availability", {"status": "available", "slots": [{"start": "x"}]})
    assert "openings" in say(shaper(facts), "We've got a couple of openings tomorrow. Which works?")


# -- fix 2: filled slots ------------------------------------------------------------------------


def test_no_question_for_a_slot_already_filled_in_any_order():
    for q, goal in (
        ("And which town is that in?", "address"),
        ("What's the address there?", "address"),
        ("Can I get your name?", "name"),
        ("Who do I have the pleasure of speaking with?", "name"),
        ("Is the number you're calling from the best one to reach you?", "callback"),
    ):
        assert question_goal(q) == goal, q
        sh = shaper(filled_goals=("name", "callback", "address", "problem"))
        out = say(sh, f"Okay, got it. {q}")
        assert "?" not in out and sh.rules.get("filled_slot_question_dropped") == 1, (q, out)
    # An open slot is still asked.
    assert "?" in say(shaper(filled_goals=("name",)), "Got it. What's the address there?")


def test_the_session_marks_known_goals_the_server_no_longer_lists_as_filled(tmp_path):
    s = CallSession(settings=Settings(), api=None, control=None, call_id="v8:c", from_number="unknown", to_number="+15550100222")  # type: ignore[arg-type]
    s.start = CallStart.from_json({"owner_name": "Dale"})
    s.goals.update({"goal": {"id": "times", "about": "x"}, "open_goals": ["times", "recap"], "known": {"name": "Sam", "address": "100 Main Street, Lakeview Springs", "problem": "drip"}})
    flags = s.reply_flags()
    assert set(flags["filled_goals"]) == {"name", "address", "problem"}
    assert flags["callback_line"].startswith("Dale will call you")
    assert "Calendar: UNKNOWN" in s.state_note_text()
    # A partial address the server still asks about stays askable.
    s.goals.update({"goal": {"id": "address", "about": "x"}, "open_goals": ["address"], "known": {"address": "Main Street"}})
    assert "address" not in s.reply_flags()["filled_goals"]


# -- fix 5: fragments, call-back once, shorter turns ------------------------------------------


def test_short_lines_ride_with_the_next_and_the_callback_is_said_once():
    sh = shaper()
    out = sh.feed("I'll make a note. So Dale knows before coming by, is the dog friendly? ") + sh.finish()
    assert out[0].startswith("I'll make a note. So Dale knows")
    sh.start_turn()
    sh.callback_said = True
    assert "call you" not in say(sh, "Dale will call you back about that. What day works best?")


# -- call 11: one caller turn, one post ---------------------------------------------------------


async def test_an_eager_line_is_posted_once_whether_confirmed_extended_or_withdrawn():
    s = CallSession(settings=Settings(), api=None, control=None, call_id="v8:c", from_number="unknown", to_number="+15550100222")  # type: ignore[arg-type]
    posts = []

    async def put(item):
        posts.append(item)

    s._utterances.put = put
    s._utterances.put_nowait = posts.append
    s.state.committed_by = "eager"
    await s.on_user_line("This is Sam Carter")
    assert posts == []
    s.release_held_post()  # Flux's final said the same
    assert [p[1] for p in posts] == ["This is Sam Carter"]
    posts.clear()
    s.state.committed_by = "eager"
    await s.on_user_line("My faucet drips")
    await s.on_line_extended("My faucet drips", "My faucet drips, it's not urgent")
    assert [p[1] for p in posts] == ["My faucet drips, it's not urgent"]
    posts.clear()
    s.state.committed_by = "eager"
    await s.on_user_line("Hi my faucet")
    s.state.eager_release_text = "Hi my faucet"
    await s.on_withdraw()
    await asyncio.sleep(0.9)
    assert posts == []  # the redo's full line is the only post
    s.state.committed_by = ""
    await s.on_user_line("Hi my faucet drips under the sink")
    assert [p[1] for p in posts] == ["Hi my faucet drips under the sink"]


# -- fix 3: the opener waits for Flux's final on an early-released line ----------------------------


async def test_the_opener_waits_for_the_final_and_never_plays_into_a_withdraw(tmp_path):
    from bot.acks import OPENER_LINES, AckLibrary
    from bot.metrics import CallMetrics
    from bot.processors import VoiceOut
    from tests.test_v6 import session as v6_session, tone

    s = v6_session(tmp_path)
    m = CallMetrics()
    m.turn_ended(time.monotonic())
    vo = VoiceOut(s.state, s.acks, m)
    pushed = []

    async def push(frame, direction=None):
        pushed.append(frame)

    vo.push_frame = push
    vo.opener_source = s.take_opener
    vo.still_after_s = 0.0
    s.state.last_user_text = "the faucet drips"
    s.plan_opener("the faucet drips")
    s.state.eager_release_mono = time.monotonic()  # Flux's final not in yet

    async def withdraw_soon():
        await asyncio.sleep(0.1)
        s.state.user_turn_open = True  # the caller went on: the turn reopened

    await asyncio.gather(vo._opener_after(0.0), withdraw_soon())
    assert not pushed


# -- call 11: no Telnyx voice beside Cartesia --------------------------------------------------


def test_no_backup_voice_unless_asked():
    assert Settings().tts_backup is False


def test_take_care_of_is_not_a_goodbye():
    # Gate run (realperson): "I can get the owner set up to take care of that for you. Who am I speaking with?"
    # ended the call as a goodbye.
    from bot import goals, pipeline, processors, style

    line = "I can get the owner set up to take care of that for you. Who am I speaking with today?"
    assert not pipeline._says_goodbye(line)
    assert not processors._GOODBYE_WORDS.search(line)
    assert not goals._CLOSE.search(line)
    assert not style._BYE.search(line)
    assert pipeline._says_goodbye("Take care, bye now.")
    assert processors._GOODBYE_WORDS.search("Okay, take care.")


def test_record_call_is_optional():
    from bot.otto_api import CallStart

    assert CallStart.from_json({}).record_call is False
    assert CallStart.from_json({"record_call": True}).record_call is True
    assert CallStart.from_json({"record_call": "yes"}).record_call is False


def test_caller_repeating_otto_after_a_pause_is_not_echo():
    # Gate (volunteer): Otto said "forty-two Birch Lane in Lakeview"; two seconds after it went quiet the caller
    # said "It's forty two Birch Lane in Lakeview" and the line was dropped as an echo.
    import time

    from bot.state import CallState

    st = CallState(started_mono=time.monotonic() - 60)
    st.note_bot_line("So that's forty two Birch Lane in Lakeview, right?")
    st.playout_until_mono = time.monotonic() - 2.5
    assert not st.is_bot_echo("It's forty two Birch Lane in Lakeview.")
    st.playout_until_mono = time.monotonic() + 0.5
    assert st.is_bot_echo("forty two Birch Lane in Lakeview")


def test_safety_exemption_ends_with_its_sentence():
    # Gate (gas): the safety line kept the whole turn exempt and ran to 49 words.
    from bot.style import shape_reply, word_count

    line = (
        "Please leave the building right now and call nine one one from outside. "
        "Once you're safely out, the owner will want your name and your address and the best number, "
        "and also what you noticed first, and whether anyone else is inside the house with you right now, "
        "and how long the smell has been there. What's your name?"
    )
    out = shape_reply(line)
    assert "leave the building" in out and out.rstrip().endswith("?")
    assert word_count(out) < 40


def test_closing_recap_is_capped():
    from bot.style import CLOSING_WORD_CAP, TurnShaper, word_count

    sh = TurnShaper()
    sh.start_turn(closing=True)
    text = ("So that's a slow drip on the kitchen faucet at forty two Birch Lane in Lakeview, one small dog, "
            "the owner calls this number to set the visit, and they'll bring the parts for the faucet too. "
            "Thanks for calling, bye now.")
    out = []
    for ch in text.split(" "):
        out += sh.feed(ch + " ")
    out += sh.finish()
    said = " ".join(out)
    assert "bye" in said.lower()
    assert word_count(said) <= CLOSING_WORD_CAP + 6


async def test_short_line_and_words_behind_it_post_once():
    # Gate: "Yeah." then "This number is good." 0.2 s later were two posts.
    import asyncio

    from bot import pipeline as pl

    posts = []

    class Q:
        def put_nowait(self, item):
            posts.append(item)

        async def put(self, item):
            posts.append(item)

    s = pl.CallSession.__new__(pl.CallSession)
    s._held_post = None
    s._held_task = None
    s._utterances = Q()
    s._hold_post("Yeah.")
    s.on_final_confirmed()
    assert posts == []
    held = s._held_post
    s._drop_held_post()
    s._hold_post(f"{held[0]} This number is good.")
    await asyncio.sleep(pl.HELD_POST_S + 0.1)
    assert [p[1] for p in posts] == ["Yeah. This number is good."]


def test_b1_only_otto_words_are_echo():
    from bot.state import CallState

    st = CallState()
    st.note_bot_line("And which room is the faucet in?")
    assert not st.words_match_bot("It's the kitchen.")
    assert st.words_match_bot("which room is the faucet in")
