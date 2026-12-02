"""Voice v5 (real call 5): release at the eager end of turn and withdraw on the caller
going on, the instant opener, notes out of the talking model, the playout marks, and
the behaviour fixes (bank, no-move check, addresses)."""

import array
import asyncio
import json
import time
from pathlib import Path

from pipecat.frames.frames import InterimTranscriptionFrame, OutputAudioRawFrame, OutputTransportMessageFrame, UserTurnResponseCancelFrame

from bot.acks import OPENER_CLASSES, OPENER_LINES, AckLibrary, clip_kinds
from bot.config import Settings
from bot.goals import Goals, askable_goal, bank_question, needs_move
from bot.metrics import CallMetrics
from bot.otto_api import ToolSpec
from bot.pipeline import TALK_TOOLS, CallSession, opener_class, tools_for_talker
from bot.playout import RTT_MARK, MarkingTelnyxSerializer
from bot.processors import VoiceOut
from bot.state import CallState
from bot.style import TurnShaper, shape_reply, speak_numbers
from bot.turns import BackchannelAwareStartStrategy, OttoTurnStopStrategy, eager_release_ok, new_words


def tone(ms: int = 300) -> bytes:
    n = 8 * ms
    return array.array("h", [3000 if i % 8 < 4 else -3000 for i in range(n)]).tobytes()


def library(tmp_path: Path) -> AckLibrary:
    lib = AckLibrary(voice_key="test", renderer=None, cache_dir=tmp_path)
    lib.clips = {line: tone() for line in OPENER_LINES}
    return lib


def session(tmp_path: Path, **settings) -> CallSession:
    s = CallSession(settings=Settings(**settings), api=None, control=None, call_id="v5:c", from_number="unknown", to_number="+15550100222")  # type: ignore[arg-type]
    s.acks = library(tmp_path)
    s.openers_on = True
    s._utterances.put_nowait = lambda item: None  # no server in these tests
    return s


# -- 1. release at the eager end of turn --------------------------------------------


def test_eager_release_only_on_words_that_read_finished():
    assert eager_release_ok("My kitchen faucet has a slow drip, it's not urgent.", "name")
    assert eager_release_ok("It's 42 Birch Lane in Lakeview.", "address")
    assert eager_release_ok("Yes.", "yes_no")
    for text, expects in (("My name is", "name"), ("It's on Maple and", "address"), ("um", None), ("", None), ("five five five", "phone")):
        assert not eager_release_ok(text, expects), text


async def test_eager_release_commits_the_words_and_ends_the_turn_at_once():
    state = CallState()
    state.user_turn_open = True
    committed = []

    async def commit(text, by="silence"):
        committed.append((text, by))
        st._turn_text = text

    st = OttoTurnStopStrategy(state, commit_transcript=commit, eager_release=True)
    stopped = []

    async def report(**kw):
        stopped.append(kw)

    st.report_user_turn_stopped = report
    assert st._should_release_on_eager("My kitchen faucet has a slow drip.")
    await st._release_on_eager("My kitchen faucet has a slow drip.")
    assert committed == [("My kitchen faucet has a slow drip.", "eager")]
    assert stopped and state.release_reason == "eager" and state.eager_release_mono > 0
    st2 = OttoTurnStopStrategy(state, commit_transcript=commit, eager_release=False)
    assert not st2._should_release_on_eager("My kitchen faucet has a slow drip.")


def test_force_end_timeout_is_reported_as_timeout():
    state = CallState()
    st = OttoTurnStopStrategy(state)
    now = time.monotonic()
    state.eot_timeout_ms = 1200
    state.last_loud_mono = now - 1.29
    state.final_eot_mono = now
    assert st._final_reason() == "timeout"
    state.last_loud_mono = now - 0.3
    assert st._final_reason() == "final"
    state.flux_trigger = "eot_timeout"
    assert st._final_reason() == "timeout"


def test_new_words_past_the_committed_line():
    assert new_words("my faucet drips", "My faucet drips, it's not urgent") == ["it's", "not", "urgent"]
    assert new_words("my faucet drips", "my faucet drips") == []
    assert new_words("my faucet drips", "the shower leaks too badly") == []


def released_state() -> CallState:
    s = CallState()
    s.eager_release_text = "my faucet has a slow drip"
    s.eager_release_mono = time.monotonic()
    s.committed_text = s.eager_release_text
    s.committed_by = "eager"
    return s


def start_strategy(state: CallState):
    st = BackchannelAwareStartStrategy(state)
    opened = []

    async def fake_open(why):
        opened.append(why)

    st._open = fake_open
    return st, opened


async def test_caller_going_on_before_any_reply_audio_withdraws_the_reply():
    state = released_state()
    withdrawn = []

    async def on_withdraw():
        withdrawn.append(True)

    state.on_withdraw = on_withdraw
    st, opened = start_strategy(state)
    await st.process_frame(UserTurnResponseCancelFrame())
    assert withdrawn and opened and "turn resumed" in opened[0]
    # The same turn: Flux's final for the full words is a new line now, not a late duplicate.
    assert state.committed_text == "" and state.eager_release_mono == 0.0 and state.withdrawn_count == 1


async def test_more_words_withdraw_within_the_window_but_not_after_it():
    state = released_state()
    st, opened = start_strategy(state)
    state.reply_audio_first_mono = time.monotonic() - 0.2  # 200 ms into the reply
    state.input_peak_db = -20.0
    state.add_playout(time.monotonic() - 0.2, 1.0, -22.0)
    await st.process_frame(InterimTranscriptionFrame(text="my faucet has a slow drip it's not urgent", user_id="", timestamp=""))
    assert opened
    late = released_state()
    st2, opened2 = start_strategy(late)
    late.reply_audio_first_mono = time.monotonic() - 0.9  # past 700 ms
    await st2.process_frame(InterimTranscriptionFrame(text="my faucet has a slow drip it", user_id="", timestamp=""))
    assert not opened2 and late.withdrawn_count == 0
    # ...but real words over the reply past the window still cut it (a barge-in, not a withdraw):
    # Flux sends no new start of turn inside its own open turn.
    await st2.process_frame(InterimTranscriptionFrame(text="my faucet has a slow drip it's not urgent", user_id="", timestamp=""))
    assert opened2 == ["caller talking over bot (same recognizer turn)"] and late.withdrawn_count == 0


async def test_the_bots_own_echo_or_a_backchannel_never_withdraws():
    state = released_state()
    st, opened = start_strategy(state)
    state.reply_audio_first_mono = time.monotonic() - 0.1
    state.opener_text_this_turn = "Oh, okay."
    state.add_playout(time.monotonic() - 0.1, 1.0, -20.0)
    state.input_peak_db = -45.0  # echo level
    await st.process_frame(InterimTranscriptionFrame(text="my faucet has a slow drip oh okay", user_id="", timestamp=""))
    await st.process_frame(InterimTranscriptionFrame(text="my faucet has a slow drip mhm", user_id="", timestamp=""))
    await st.process_frame(UserTurnResponseCancelFrame())  # resumed, but at echo level: wait for words
    assert not opened
    await st.process_frame(InterimTranscriptionFrame(text="my faucet has a slow drip under the sink", user_id="", timestamp=""))
    assert opened  # real words after a resume


async def test_a_withdrawn_reply_never_reaches_context_transcript_or_server(tmp_path):
    s = session(tmp_path)
    posted = []
    s._utterances.put_nowait = lambda item: posted.append(item)

    async def put(item):
        posted.append(item)

    s._utterances.put = put
    await s.on_user_line("my faucet has a slow drip")
    s.state.eager_release_text = "my faucet has a slow drip"
    await s.on_withdraw()
    await s.on_assistant_line("Oh no, a slow drip. What's your name?", True)
    assert all(m.get("role") != "assistant" for m in s.transcript.messages)
    assert not any(p[0] == "assistant" for p in posted)
    await s.on_user_line("my faucet has a slow drip, it's not urgent")
    users = [m["content"] for m in s.transcript.messages if m["role"] == "user"]
    assert users == ["my faucet has a slow drip, it's not urgent"]

    class Ctx:
        def __init__(self, msgs):
            self.msgs = msgs

        def get_messages(self):
            return list(self.msgs)

        def set_messages(self, m):
            self.msgs = m

    ctx = Ctx([
        {"role": "assistant", "content": "Thanks for calling, how can I help?"},
        {"role": "user", "content": "my faucet has a slow drip"},
        {"role": "assistant", "content": "Oh no, a slow"},
        {"role": "user", "content": "my faucet has a slow drip, it's not urgent"},
    ])
    s.shape(ctx)
    contents = [m.get("content") for m in ctx.msgs if m.get("role") in ("user", "assistant")]
    assert contents == ["Thanks for calling, how can I help?", "my faucet has a slow drip, it's not urgent"]


# -- 2. the opener --------------------------------------------------------------------


def test_opener_classes_have_five_or_more_short_wordings_and_problems_are_never_cheerful():
    for cls, lines in OPENER_CLASSES.items():
        assert len(set(lines)) >= 5, cls
        assert all(len(line.split()) <= 3 for line in lines), cls
    cheerful = {"great", "perfect", "awesome", "nice", "cool"}
    assert not any(w.strip(",.").lower() in cheerful for line in OPENER_CLASSES["problem"] for w in line.split())
    assert clip_kinds("tools_only", True) == ("hold", "opener") and clip_kinds("off", True) == ("opener",)


def test_opener_class_follows_what_the_caller_did():
    assert opener_class("How much does that cost?", "free") == "question"
    assert opener_class("Yeah.", "yes_no") == "yes_no"
    assert opener_class("Sam Carter.", "name") == "name"
    assert opener_class("It's 42 Birch Lane.", "free") == "address"
    assert opener_class("Tomorrow morning.", "time") == "time"
    assert opener_class("My kitchen faucet has a slow drip, it's not urgent.", "name") == "problem"


def test_opener_planned_in_the_request_played_once_never_repeated_two_turns_in_three(tmp_path):
    s = session(tmp_path)
    played = []
    lines = ["the faucet drips", "it's under the sink", "it started last week", "it's getting worse", "and it squeaks"]
    for line in lines:
        s.state.turn_open_mono = time.monotonic()
        s.state.last_user_text = line
        planned = s.plan_opener(line)
        s.plan_opener(line)  # a second request for the same turn reuses the decision
        s.metrics.turn_ended(time.monotonic())
        if planned:
            picked = s.take_opener()
            s.metrics.opener(picked[0], time.monotonic())
            played.append(picked[0])
        else:
            played.append(None)
        time.sleep(0.002)
    # never three in a row, never the same wording twice
    assert all(not (a and b and c) for a, b, c in zip(played, played[1:], played[2:]))
    words = [p for p in played if p]
    assert len(words) == len(set(words)) and len(words) >= 2


def test_no_opener_on_the_safety_path_or_the_goodbye(tmp_path):
    s = session(tmp_path)
    assert s.plan_opener("I smell gas in the kitchen") is None
    s.state.hang_up_after_reply = True
    assert s.plan_opener("no that's all") is None


def test_the_request_is_told_its_reply_began_with_the_opener(tmp_path):
    s = session(tmp_path)

    class Ctx:
        msgs = [{"role": "assistant", "content": "Hi, how can I help?"}, {"role": "user", "content": "my faucet drips"}]

        def get_messages(self):
            return list(self.msgs)

        def set_messages(self, m):
            self.msgs = m

    ctx = Ctx()
    s.shape(ctx)
    planned = s._opener_plan[1]
    note = next(m["content"] for m in ctx.msgs if m.get("role") == "system")
    assert planned and f'already begun out loud with "{planned}"' in note
    # Played: the opener heads that assistant turn in the next request's context.
    s.state.last_user_text = "my faucet drips"
    s.take_opener()
    ctx.msgs = ctx.msgs + [{"role": "assistant", "content": "What's your name?"}, {"role": "user", "content": "Sam."}]
    s.shape(ctx)
    reply = next(m["content"] for m in ctx.msgs if m.get("role") == "assistant" and "name" in m["content"])
    assert reply.startswith(planned)


def test_okay_okay_doubling_cannot_be_spoken():
    for opener, model, never in (
        ("Okay.", "Okay. Okay, so what's the address there?", "okay"),
        ("Oh, okay.", "Oh okay, a slow drip. What's your name?", "oh okay"),
        ("Mm, yeah.", "Mm, yeah. That'll nag at you. Can I grab your name?", "mm yeah"),
        ("Got it.", "Got it, got it. And the address?", "got it"),
    ):
        sh = TurnShaper()
        sh.start_turn()
        sh.opener = opener
        out = sh.feed(model + " ") + sh.finish()
        said = " ".join(out).lower().replace(",", "").replace(".", "")
        assert not said.startswith(never), (opener, said)
        assert sh.rules.get("opener_echo_dropped")
    # Without an opener the model's own words stand.
    assert shape_reply("Okay, so what's the address there?").startswith("Okay")


async def test_voice_out_plays_the_opener_only_when_no_reply_is_ready(tmp_path):
    s = session(tmp_path)
    state = s.state
    m = CallMetrics()
    m.turn_ended(time.monotonic())
    vo = VoiceOut(state, s.acks, m)
    pushed = []

    async def push(frame, direction=None):
        pushed.append(frame)

    vo.push_frame = push
    vo.marks = True
    vo.opener_source = s.take_opener
    state.last_user_text = "my faucet drips"
    s.plan_opener("my faucet drips")
    await vo._opener_after(0.0)
    assert isinstance(pushed[0], OutputAudioRawFrame) and state.opener_text_this_turn
    assert isinstance(pushed[1], OutputTransportMessageFrame) and pushed[1].message["event"] == "mark"
    assert m.current.opener == state.opener_text_this_turn and state.reply_audio_first_mono
    # The model's first clause is already on its way: no opener.
    pushed.clear()
    state.opener_text_this_turn = ""
    state.reply_audio_first_mono = 0.0
    state.reply_text_started = True
    state.last_user_text = "it's under the sink"
    s.plan_opener("it's under the sink")
    await vo._opener_after(0.0)
    assert not pushed


# -- 3. notes out of the talking model ------------------------------------------------


def test_the_talking_model_keeps_only_tools_the_caller_waits_on():
    tools = [ToolSpec(name=n, description="", parameters={}, path=f"/tools/{n}") for n in (
        "save_intake", "triage_call", "check_service_area", "check_availability", "book_slot", "get_approved_answer", "request_human", "mark_spam_call",
    )]
    kept = {t.name for t in tools_for_talker(tools)}
    assert kept == TALK_TOOLS
    assert "save_intake" in {t.name for t in tools_for_talker(tools, save_intake=True)}
    assert not Settings().save_intake_tool


# -- 4. playout marks -------------------------------------------------------------------


async def test_mark_echoes_are_read_and_the_stream_round_trip_logged():
    got = []
    ser = MarkingTelnyxSerializer(stream_id="s", outbound_encoding="PCMU", inbound_encoding="PCMU", call_control_id="c", api_key=None, params=MarkingTelnyxSerializer.InputParams(auto_hang_up=False), on_mark=got.append)
    ser.rtt_sent_mono = time.monotonic() - 0.08
    assert await ser.deserialize(json.dumps({"event": "mark", "stream_id": "s", "mark": {"name": RTT_MARK}})) is None
    assert ser.rtt_ms is not None and 60 <= ser.rtt_ms <= 200
    assert await ser.deserialize(json.dumps({"event": "mark", "mark": {"name": "r1"}})) is None
    assert got == ["r1"]


# -- 5. behaviour fixes -------------------------------------------------------------------


def test_bank_never_asks_a_known_or_closed_goal():
    g = Goals()
    # Real call 5: the server's goal still named the name, which was already known.
    g.update({"goal": {"id": "name", "about": "their name"}, "open_goals": ["address", "recap"], "known": {"name": "Sam"}})
    assert askable_goal(g) == "address"
    q = bank_question(g, set())
    assert "name" not in q.lower()
    done = Goals()
    done.update({"goal": {"id": "name", "about": "x"}, "open_goals": ["goodbye"], "known": {"name": "Sam"}})
    assert askable_goal(done) is None
    assert "?" not in bank_question(done, set())  # a neutral line, never a re-ask
    assert not needs_move(False, False, "ok", done, False, "Okay, noted.")


def test_news_from_a_lookup_counts_as_the_move():
    g = Goals()
    g.update({"goal": {"id": "times", "about": "a time"}, "open_goals": ["times"], "known": {}})
    assert needs_move(False, False, "100 Main Street", g, False, "Yep, we go out that way.")
    assert not needs_move(False, False, "100 Main Street", g, False, "Yep, we go out that way.", news=True)


async def test_no_move_is_judged_after_a_tool_call_that_starts_right_behind_the_text(tmp_path, monkeypatch):
    """Real call 5, 07:31:48: "made no move" fired over a reply whose area check was starting."""
    import bot.pipeline as pl

    monkeypatch.setattr(pl, "MOVE_CHECK_S", 0.02)
    s = session(tmp_path)
    s.goals.update({"goal": {"id": "address", "about": "where"}, "open_goals": ["address"], "known": {}})
    s.state.last_user_text = "it's on Main"
    pushed = []

    class Tap:
        async def push_frame(self, frame, direction=None):
            pushed.append(frame)

    s.tap = Tap()
    await s.on_reply_done(False, False, "Okay, Main Street.")
    s.on_tools_started(1)  # the lookup starts just after the text
    await asyncio.sleep(0.06)
    assert not pushed
    s.tools_in_flight = 0
    s.state.tool_running = False
    s.state.last_tool_start_mono = 0.0
    await s.on_reply_done(False, False, "Okay, Main Street.")
    await asyncio.sleep(0.06)
    assert pushed  # a real no-move still gets the one re-ask


def test_an_address_is_said_once_a_reply_and_as_words():
    said = shape_reply("Okay, 100 Main Street. So that's 100100 Main Street, got it. What's your name?")
    assert said.lower().count("main street") == 1
    assert "one hundred Main Street" in said
    assert speak_numbers("It's 42 birch lane.") == "It's forty-two birch lane."
    assert speak_numbers("1 0 1 Main Street") == "one oh one Main Street"


def test_greetings_and_fillers_alone_never_release_early():
    assert not eager_release_ok("Hi. Yeah.", "free")
    assert not eager_release_ok("Um, okay.", "name")
    assert eager_release_ok("Yeah.", "yes_no")


async def test_a_final_that_says_more_inside_the_window_withdraws_and_becomes_the_turns_line():
    from pipecat.frames.frames import TranscriptionFrame
    from pipecat.processors.frame_processor import FrameDirection

    from bot.processors import CallerTap

    state = released_state()
    lines, pushed = [], []

    async def on_line(text):
        lines.append(text)

    tap = CallerTap(state, on_line)

    async def push(frame, direction=None):
        pushed.append(frame)

    tap.push_frame = push
    st, opened = start_strategy(state)

    async def fake_open(why):
        opened.append(why)
        state.user_turn_open = True

    st._open = fake_open
    await tap.process_frame(TranscriptionFrame(text="My faucet has a slow drip, it's not urgent.", user_id="", timestamp=""), FrameDirection.DOWNSTREAM)
    assert opened and state.withdrawn_count == 1
    assert lines == ["My faucet has a slow drip, it's not urgent."] and isinstance(pushed[-1], TranscriptionFrame)


def test_a_slow_first_clause_goes_out_as_its_first_words_but_never_a_number_or_a_question():
    sh = TurnShaper()
    sh.start_turn()
    assert sh.feed("Oh no, a drip under the kitchen sink that keeps") == []  # no boundary after "Oh no," (two words)
    piece = sh.take_first_piece()
    assert piece and piece[0].startswith("Oh no, a drip under the kitchen sink that") and "keeps" not in piece[0]
    rest = sh.feed(" going all night. What's your name? ") + sh.finish()
    assert " ".join(piece + rest).count("keeps going") == 1
    assert sh.take_first_piece() == []  # only the first piece, once
    for start in ("It's about $150 for the", "What's the address there for the", "We can be there at 8 or"):
        sh2 = TurnShaper()
        sh2.start_turn()
        sh2.feed(start)
        assert sh2.take_first_piece() == [], start
