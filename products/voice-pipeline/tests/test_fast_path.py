"""Voice v2: the fast path after a lookup, the owner's name, what a question waits for,
[laughter], prosody tags and the voice settings."""

import asyncio
from dataclasses import replace

from pipecat.frames.frames import TTSSpeakFrame

from bot.config import Settings
from bot.otto_api import CallStart, UtteranceAnswer
from bot.pipeline import CallSession, server_goodbye, stall_fallback
from bot.style import TurnShaper, emotion_for, expects_for_question, pick_variant


class FakeLLM:
    def __init__(self):
        self.pushed = []

    async def push_frame(self, frame, direction=None):
        self.pushed.append(frame)


def session(**settings) -> CallSession:
    s = CallSession(settings=Settings(**settings), api=None, control=None, call_id="v3:c", from_number="unknown", to_number="+15550100222")  # type: ignore[arg-type]
    s.llm = FakeLLM()
    s.start = CallStart.from_json({"owner_name": "Dale"})
    return s


AREA = {
    "status": "covered",
    "say": "Good news, you're in our area.",
    "say_variants": ["Good news, you're in our area.", "Yep, we go out that way all the time."],
    "next_question": 'next, ask the caller: "When would you like someone out?"',
    "expects": "time",
}


async def test_only_the_say_line_is_spoken_and_the_model_always_follows():
    """Voice v3: the server's question is never glued on; the model makes the move
    in the same breath, in its own words."""
    s = session()
    s._utterances.put_nowait = lambda item: None
    fast = await s.on_tool_result("check_service_area", dict(AREA), 90, "tc1")
    assert fast is not None and fast.run_llm is True
    assert fast.spoken in AREA["say_variants"] and "?" not in fast.spoken
    spoken = [f for f in s.llm.pushed if isinstance(f, TTSSpeakFrame)]
    assert [f.text for f in spoken] == [fast.spoken] and spoken[0].append_to_context is False
    # It is in the transcript, the ledger and the context map (as an assistant turn after its result).
    assert s.transcript.messages[-1] == {**s.transcript.messages[-1], "role": "assistant", "content": fast.spoken}
    assert s.spoken_after_tool == {"tc1": fast.spoken} and fast.spoken in s.ledger.lines
    assert s.state.expects == "time"


async def test_a_limit_or_wrap_up_answer_still_gets_its_model_turn():
    """Review findings: a limit_reached or wrap_up answer must not be spoken as the whole reply."""
    s = session()
    limit = {"ok": False, "status": "limit_reached", "say": "Let me have Dale follow up on that on the call back.", "instruction": "save the intake and wrap up", "next_question": 'next, ask the caller: "Do you have pets?"'}
    fast = await s.on_tool_result("check_availability", limit, 40)
    assert fast.run_llm is True and "pets" not in fast.spoken
    wrap = {"status": "covered", "say": "Good news, you're in our area. Do you have pets?", "wrap_up": True, "next_question": 'next, ask the caller: "Do you have pets?"'}
    fast = await session().on_tool_result("check_service_area", wrap, 40)
    assert fast.run_llm is True and fast.spoken == "Good news, you're in our area."


async def test_no_say_line_means_the_usual_second_pass():
    s = session()
    assert await s.on_tool_result("save_intake", {"status": "saved", "next_question": 'next, ask the caller: "Anything else?"'}, 50) is None
    assert s.state.tool_result_pending_reply and s.llm.pushed == []


async def test_fast_path_off_in_an_emergency_while_ending_or_by_setting():
    s = session()
    s.state.emergency_active = True
    assert await s.on_tool_result("check_service_area", dict(AREA), 90) is None
    s = session()
    s.state.hang_up_after_reply = True
    assert await s.on_tool_result("check_service_area", dict(AREA), 90) is None
    s = session(fast_say=False)
    assert await s.on_tool_result("check_service_area", dict(AREA), 90) is None


async def test_question_glued_on_by_an_older_server_comes_off():
    s = session()
    result = {"ok": False, "say": "I can't pull up the calendar right now, so Dale will call you to set a time. What's the address?", "next_question": 'Ask the caller next, in these words: "What\'s the address?"'}
    fast = await s.on_tool_result("check_availability", result, 40)
    assert "address" not in fast.spoken and fast.spoken.endswith("set a time.")


async def test_numbers_spoken_and_variants_not_repeated_in_a_call():
    s = session()
    times = {"status": "available", "say": "Okay, I've got tomorrow at 8 AM.", "say_variants": ["Okay, I've got tomorrow at 8 AM.", "The first opening is tomorrow at 8 AM."]}
    a = await s.on_tool_result("check_availability", dict(times), 40)
    # A wider look with other slots is a new answer (the same answer again is said once a call).
    b = await s.on_tool_result("check_availability", {**times, "slots": [{"start": "2026-12-03T14:00:00Z"}]}, 40)
    assert "eight" in a.spoken.lower() and "8" not in a.spoken
    assert a.spoken != b.spoken


def test_pick_variant_falls_back_to_say():
    used: set[str] = set()
    assert pick_variant({"say": "Okay."}, used) == "Okay."
    assert pick_variant({}, used) is None


async def test_a_question_the_agent_asked_sets_expects_and_a_later_hint_does_not_override():
    s = session()
    await s.on_asked(expects_for_question("What's the address there?"))
    assert s.state.expects == "address"
    # The server's answer to the agent's own line names the step after: it must not change what we wait for now.
    await s.act_on(UtteranceAnswer(next_question='next, ask the caller: "Do you have pets?"', expects="yes_no"))
    assert s.state.expects == "address"
    # The caller answered: the next hint counts again.
    await s.on_user_line("It's 42 Birch Lane.")
    await s.act_on(UtteranceAnswer(next_question='next, ask the caller: "Do you have pets?"', expects="yes_no"))
    assert s.state.expects == "yes_no"
    for t in s._tasks:
        t.cancel()


def test_expects_from_the_words_asked():
    cases = {
        "Is the number you're calling from the best callback number?": "yes_no",
        "What's the best number to reach you?": "phone",
        "Can I get your name?": "name",
        "Gotcha. And what city is that in?": "address",
        "When would you like someone out?": "time",
        "Do you have pets?": "yes_no",
        "Anything else I can help with?": "free",
        "What's going on with it?": "free",
    }
    for question, kind in cases.items():
        assert expects_for_question(question) == kind, question


def test_owner_name_in_the_lines_this_side_says():
    assert server_goodbye("Dale") == "Thanks for calling. Dale gets your details now and will call you to set it up. Bye now."
    assert "The owner gets" in server_goodbye(None)
    assert stall_fallback("Dale").startswith("Sorry, I'm having trouble on my end, so I'll have Dale call you right back.")
    shaper = TurnShaper(owner="Dale")
    shaper.start_turn(closing=True)
    out = shaper.feed("Thanks for calling. ") + shaper.finish()
    assert "Dale gets your details now and will call you to set it up." in " ".join(out)


def test_laughter_once_a_call_and_only_when_the_voice_can():
    shaper = TurnShaper(allow_laughter=True)
    shaper.start_turn()
    first = " ".join(shaper.feed("Ha, [laughter] fair enough, Sam. ") + shaper.finish())
    shaper.start_turn()
    second = " ".join(shaper.feed("[laughter] Okay, and the address? ") + shaper.finish())
    assert "[laughter]" in first and "[laughter]" not in second
    assert shaper.rules.get("cue_dropped") == 1
    plain = TurnShaper()
    plain.start_turn()
    out = " ".join(plain.feed("[laughter] [sighs] Okay, gotcha. ") + plain.finish())
    assert "[" not in out


def test_emotion_follows_the_words():
    assert emotion_for("Nothing's showing open right now, so Dale will call you.") == "sympathetic"
    assert emotion_for("Get everyone out of the house now and call 911.", emergency=True) == "calm"
    assert emotion_for("Thanks for calling, bye now.", closing=True) == "content"
    assert emotion_for("What's the address there?") is None


async def test_prosody_tag_on_the_fast_line_only_when_on():
    s = session(prosody=True)
    s.prosody = True  # set per call when the voice is Cartesia
    await s.on_tool_result("check_availability", {"status": "pending", "say": "Nothing's showing open right now, so Dale will see what can move."}, 40)
    assert s.llm.pushed[0].text.startswith('<emotion value="sympathetic"/>')
    s = session()
    await s.on_tool_result("check_availability", {"status": "pending", "say": "Nothing's showing open right now, so Dale will see what can move."}, 40)
    assert not s.llm.pushed[0].text.startswith("<")


def test_voice_settings_from_env(monkeypatch):
    monkeypatch.setenv("TTS_SPEED", "2.0")
    monkeypatch.setenv("TTS_EMOTION", "Content")
    monkeypatch.setenv("PROSODY", "on")
    monkeypatch.setenv("FAST_SAY", "off")
    s = Settings.from_env()
    assert s.tts_speed == 1.5 and s.tts_emotion == "content" and s.prosody and not s.fast_say
    monkeypatch.setenv("TTS_EMOTION", "made-up")
    monkeypatch.delenv("TTS_SPEED")
    s = Settings.from_env()
    assert s.tts_emotion is None and s.tts_speed is None
    from bot import providers

    assert providers.generation_config(s) == {}
    tuned = replace(s, tts_speed=0.9, tts_emotion="content")
    assert providers.generation_config(tuned) == {"speed": 0.9, "emotion": "content"}
    choice = providers.TTSChoice("cartesia", "voice-1", model="sonic-3.6")
    assert providers.clip_key(s, choice) != providers.clip_key(tuned, choice)


def test_owner_name_parsed_from_start():
    assert CallStart.from_json({"owner_name": "Dale"}).owner_name == "Dale"
    assert CallStart.from_json({}).owner_name is None
    assert CallStart.from_json({"owner_name": "  "}).owner_name is None
