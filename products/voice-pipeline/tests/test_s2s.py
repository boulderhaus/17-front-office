"""s2s (bot/s2s.py): the prompt, the area list, the model's settings, the metrics, turn-taking state, and the
server's BOT_MODE choice. No network: the Gemini service is built, never connected."""

import asyncio
import json
import time

import pytest

from bot import baseline, s2s
from bot.s2s import (
    S2SMetrics,
    TURN_RULES,
    area_served,
    build_llm,
    pcm_from_wav,
    s2s_prompt,
    vad_params,
)
from tests.test_baseline import PROMPT

AREA_PROMPT = PROMPT.replace("Today is Wednesday.", "Area served: Springfield IL, 62701, Lakeview IL and nearby. Today is Wednesday.")


def test_prompt_has_speech_rules_not_the_text_rules():
    p = s2s_prompt(AREA_PROMPT)
    assert TURN_RULES in p and baseline.TURN_RULES not in p
    assert "speech recognition" not in p
    assert "STATE" not in p and "The office" not in p
    assert baseline.SAFETY in p and baseline.EXAMPLES not in p and "<example>" not in p
    assert "never \"let me check\"" in p
    assert "A town in the Area served list is covered" in p
    assert p.rstrip().endswith("Today is Wednesday.")


def test_prompt_with_prefetched_times_drops_the_lookup_lines():
    times = "Tomorrow at 9 AM or 1 PM.\nslot_start values for book_slot only (never say these): 2026-12-03T15:00:00Z"
    p = s2s_prompt(AREA_PROMPT, times)
    assert "\n".join(s2s.TOOL_LINES_PREFETCHED) in p
    assert "\n".join(baseline.TOOL_LINES_PREFETCHED) not in p
    assert "check_availability once" not in p
    assert p.rstrip().endswith("2026-12-03T15:00:00Z")


def test_prompt_with_no_times():
    p = s2s_prompt(AREA_PROMPT, baseline.NO_TIMES)
    assert "\n".join(s2s.TOOL_LINES_NO_TIMES) in p
    assert "nothing to check or book" in p


def test_numbers_are_said_not_written():
    server = PROMPT.replace("# Tools", "- Numbers, times and addresses the way people say them. No lists.\n\n# Tools")
    p = s2s_prompt(server)
    assert "Write numbers the normal way" not in p
    assert "Say numbers, times and addresses the way people say them" in p


def test_area_served_reads_the_facts_line():
    assert area_served(AREA_PROMPT) == ["Springfield IL", "62701", "Lakeview IL"]
    assert area_served("Area served: Sarasota FL. Today is Monday.") == ["Sarasota FL"]
    assert area_served(PROMPT) == []


def test_vad_defaults_and_env(monkeypatch):
    from pipecat.services.google.gemini_live.llm import EndSensitivity, StartSensitivity

    for k in ("S2S_VAD_START", "S2S_VAD_END", "S2S_SILENCE_MS", "S2S_PREFIX_MS"):
        monkeypatch.delenv(k, raising=False)
    v = vad_params()
    assert v.start_sensitivity == StartSensitivity.START_SENSITIVITY_LOW
    assert v.end_sensitivity == EndSensitivity.END_SENSITIVITY_HIGH
    assert v.silence_duration_ms == 400 and v.prefix_padding_ms is None
    monkeypatch.setenv("S2S_VAD_START", "high")
    monkeypatch.setenv("S2S_VAD_END", "low")
    monkeypatch.setenv("S2S_SILENCE_MS", "550")
    monkeypatch.setenv("S2S_PREFIX_MS", "40")
    v = vad_params()
    assert v.start_sensitivity == StartSensitivity.START_SENSITIVITY_HIGH
    assert v.end_sensitivity == EndSensitivity.END_SENSITIVITY_LOW
    assert v.silence_duration_ms == 550 and v.prefix_padding_ms == 40


def test_llm_settings_and_gemini4_takes_the_3x_paths(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "test-key-not-real")
    monkeypatch.delenv("S2S_MODEL", raising=False)
    monkeypatch.delenv("S2S_VOICE", raising=False)
    tools = [baseline.SAVE_INTAKE]
    llm = build_llm("You are Otto.", tools, greet=False)
    assert llm._settings.model == "gemini-4-live"
    assert llm._settings.voice == "en-us-cleo"
    assert llm._settings.language == "en-US"
    assert llm._settings.vad.silence_duration_ms == 400
    assert llm._is_gemini_3  # 4.x: the nudge after a note, no blank user turn on the seed
    assert llm._inference_on_context_initialization is False
    monkeypatch.setenv("S2S_VOICE", "sulafat")
    monkeypatch.setenv("S2S_MODEL", "gemini-3.8-live")
    llm = build_llm("You are Otto.", tools, greet=True)
    assert llm._settings.voice == "sulafat" and llm._is_gemini_3 and llm._inference_on_context_initialization


def test_tools_block(monkeypatch):
    """Every tool BLOCKING: nothing fills the wait, and the model speaks after the answer (gate run 1: a silent
    NON_BLOCKING save_intake left 7.6 s of silence)."""
    monkeypatch.setenv("GEMINI_API_KEY", "test-key-not-real")
    area = baseline.ToolSpec(name="check_service_area", description="Area.", parameters={"type": "object", "properties": {"address": {"type": "string"}}, "required": ["address"]}, path="/tools/check-service-area")
    llm = build_llm("You are Otto.", [area, baseline.SAVE_INTAKE], greet=False)

    async def h(params):
        return None

    llm.register_function("check_service_area", h, cancel_on_interruption=True)
    llm.register_function("save_intake", h)
    decls = [{"function_declarations": [{"name": "check_service_area"}, {"name": "save_intake"}]}]
    llm._tag_tool_behaviors(decls)
    by = {d["name"]: d.get("behavior") for d in decls[0]["function_declarations"]}
    assert by == {"check_service_area": "BLOCKING", "save_intake": "BLOCKING"}


def test_metrics_turns_and_cost(caplog):
    from pipecat.metrics.metrics import LLMTokenUsage, LLMUsageMetricsData

    m = S2SMetrics()
    caller_end = time.monotonic()
    m.tool("check_service_area", 12)
    m.reply_started(caller_end)
    m.model_audio()
    m.first_audio()
    m.spoke("You're covered.")
    m.add([LLMUsageMetricsData(processor="llm", model="gemini-4-live", value=LLMTokenUsage(prompt_tokens=1000, completion_tokens=200, total_tokens=1200, input_audio_tokens=600, output_audio_tokens=180))])
    turn = m.current
    m.close()
    s = turn.summary()
    assert s["bot"] == "s2s" and s["tool_name"] == "check_service_area" and s["tool_ms"] == 12
    assert s["model_first_audio_ms"] is not None and s["first_audio_ms"] is not None and s["chars_spoken"] == len("You're covered.")
    assert (m.text_in, m.audio_in, m.text_out, m.audio_out) == (400, 600, 20, 180)
    usd = m.usd(60.0)
    model = (400 * 0.75 + 600 * 3.0 + 20 * 4.5 + 180 * 12.0) / 1e6
    assert usd["usd_model"] == round(model, 4)
    assert usd["usd_per_min"] == round(model + s2s.TELNYX_PER_MIN, 4)


def test_reply_without_recent_caller_audio_has_no_caller_end():
    m = S2SMetrics()
    m.reply_started(time.monotonic() - 30)
    assert m.current.caller_end is None


def test_wav_from_the_tts_is_unwrapped():
    import io
    import wave

    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(24000)
        w.writeframes(b"\x01\x00" * 240)
    pcm, rate = pcm_from_wav(buf.getvalue())
    assert rate == 24000 and len(pcm) == 480
    assert pcm_from_wav(b"\x00\x00" * 10) == (b"\x00\x00" * 10, 24000)


class _Settings:
    silence_reprompt_s = 6.0
    telnyx_api_key = ""


def _call():
    return s2s.S2SCall(_Settings(), api=None, control=None, call_id="c1", from_number="+13125550130")


def test_caller_level_marks_talking_and_quiet():
    call = _call()
    loud, quiet = -20.0, -70.0
    call.caller_audio(loud, 0.05)
    assert not call.user_speaking  # 50 ms is a click, not talk
    call.caller_audio(loud, 0.06)
    assert call.user_speaking and call.caller_voiced_at > 0
    call.caller_voiced_at -= 1.0
    call.caller_audio(quiet, 0.02)
    assert not call.user_speaking


def test_no_lookup_nudge_on_this_bot():
    call = _call()
    assert not call.promised_without_tool("Let me check what's open.")


def test_goodbye_hang_up_waits_for_quiet_and_stops_if_the_call_goes_on():
    async def go():
        call = _call()
        ended = []

        async def end_call(reason, line):
            ended.append(reason)

        call.end_call = end_call
        call.posts = []
        call.post = lambda role, text: None
        # A goodbye line, then quiet: hang up.
        call.replies_started = 1
        await call.on_assistant_line("Thanks for calling, bye now.")
        call.reply_ended_at = call.bot_stopped_at = time.monotonic() - 2
        await asyncio.wait_for(call._hangup, 3)
        assert ended == ["agent_goodbye"]
        # A goodbye, then the caller says more and the next reply isn't a goodbye: the call stays.
        call2 = _call()
        call2.end_call = end_call
        call2.post = lambda role, text: None
        call2.replies_started = 1
        await call2.on_assistant_line("Okay, bye now.")
        call2.replies_started = 2
        call2.reply_ended_at = time.monotonic() - 2
        call2.bot_stopped_at = time.monotonic() - 2
        await asyncio.wait_for(call2._hangup, 3)
        assert ended == ["agent_goodbye"]

    asyncio.run(go())


def test_server_picks_s2s_only_when_asked(monkeypatch):
    import inspect

    from bot import server

    src = inspect.getsource(server.ws)
    assert 'BOT_MODE' in src and '"s2s"' in src and '"baseline"' in src
    assert src.index('"s2s"') < src.index("await run_call(websocket, settings)")


def test_greeting_pauses_are_tightened():
    rate = 8000
    tone = (b"\x00\x40" * (rate // 50)) * 10  # 200 ms loud
    gap = b"\x00\x00" * (rate // 50) * 20  # 400 ms quiet
    pcm = gap[: len(gap) // 4] + tone + gap + tone
    out = s2s.tighten_pauses(pcm, rate)
    assert len(out) == len(pcm) - (len(gap) - len(gap) // 2)  # the inner pause is cut to 200 ms, the edges kept
    assert s2s.tighten_pauses(tone, rate) == tone


def test_coverage_and_times_lines_point_at_the_prompt():
    server = AREA_PROMPT.replace(
        "- problem: what's going on",
        "- problem: what's going on\n- coverage: check_service_area once you have the address\n- times: once the address is covered, check_availability, then the booking rule",
    ).replace("# Tools\n", "# Tools\n- Never say a price, an open time or whether an address is covered unless a tool returned it on this call.\n").replace(
        "# Facts", "# Booking\nAfter check_availability: two or more open, offer exactly two.\n\n# Facts"
    )
    times = "Tomorrow at 9 AM.\nslot_start values for book_slot only (never say these): 2026-12-03T15:00:00Z"
    p = s2s_prompt(server, times)
    assert s2s.COVERAGE_LINE[1] in p and "- coverage: check_service_area once" not in p
    assert s2s.TIMES_PREFETCHED in p and "check_availability" not in p
    assert s2s.NEVER_SAY_LINE[1] in p
    assert "With the Open times: two or more open" in p
    p = s2s_prompt(server, baseline.NO_TIMES)
    assert s2s.TIMES_NONE in p
    p = s2s_prompt(server)
    assert "check_availability, then the booking rule" in p and "After check_availability:" in p


def test_a_goodbye_tacked_onto_a_question_does_not_hang_up():
    async def go():
        call = _call()
        call.post = lambda role, text: None
        call.replies_started = 1
        await call.on_assistant_line("It's a request, so the owner will call to confirm. Do you have any pets? Have a good day!")
        assert call._hangup is None and call.goodbye_reply == -1
        assert call.callback_said
        await call.on_assistant_line("Got it, one dog. Thanks for calling, bye now.")
        assert call._hangup is not None and call.goodbye_reply == 1
        call._hangup.cancel()

    asyncio.run(go())


def test_save_intake_spec_says_alone_at_the_end():
    assert s2s.SAVE_INTAKE.path == baseline.SAVE_INTAKE.path and s2s.SAVE_INTAKE.parameters == baseline.SAVE_INTAKE.parameters
    assert "alone" in s2s.SAVE_INTAKE.description and "never with another tool" in s2s.SAVE_INTAKE.description
    p = s2s_prompt(AREA_PROMPT, baseline.NO_TIMES)
    assert s2s.SAVE_LINE in p and "together with your goodbye line" not in p


# ---------------------------------------------------------------- round 2: times, guards, notes, number check


def test_spoken_slot_rounds_to_the_half_hour_and_says_the_day():
    from datetime import datetime, timezone

    now = datetime(2026, 12, 2, 19, 2, tzinfo=timezone.utc)  # 1:02 PM in Chicago
    say = lambda iso: s2s.spoken_slot(iso, "America/Chicago", now)  # noqa: E731
    assert say("2026-12-02T21:11:00Z") == "today around 3 in the afternoon"
    assert say("2026-12-03T14:03:56Z") == "tomorrow around 8 in the morning"
    assert say("2026-12-02T21:20:00Z") == "today around 3:30 in the afternoon"
    assert say("2026-12-04T15:00:00Z") == "Friday at 9 in the morning"
    assert say("2026-12-04T18:00:00Z") == "Friday at noon"
    assert say("2026-12-02T23:30:00Z") == "today at 5:30 in the evening"
    assert s2s.spoken_slot("2026-12-02T21:00:00Z", "Not/AZone", now) == "today at 9 in the evening"  # unknown zone: UTC


def test_open_times_text_pairs_words_with_slot_starts():
    from datetime import datetime, timezone

    got = {"status": "available", "spokenSummary": "Today: 3:11 PM CST", "slots": [{"start": "2026-12-02T21:11:00Z"}, {"start": "2026-12-03T14:03:56Z"}]}
    text, words = s2s.open_times_spoken(got, "America/Chicago", datetime(2026, 12, 2, 19, 2, tzinfo=timezone.utc))
    assert "- today around 3 in the afternoon (book_slot slot_start: 2026-12-02T21:11:00Z)" in text
    assert "3:11" not in text and "never said" in text
    assert words["2026-12-03T14:03:56Z"] == "tomorrow around 8 in the morning"
    assert s2s.open_times_spoken({"status": "pending"}, "America/Chicago") == (None, {})


def test_prompt_rules_for_round_two():
    p = s2s_prompt(AREA_PROMPT)
    assert "Exactly one question per turn" in p
    assert "Never a clock time like \"three-eleven\"" in p
    assert "asked whether the number they're calling from is the best one" in p
    assert "Never say a phone number" in p
    assert "say its \"say\" line" in p


def test_digit_runs_and_the_guard():
    assert s2s.digit_run("call you at three one two, five five five, zero one three zero") == 10
    assert s2s.digit_run("312-555-0130") == 10
    assert s2s.digit_run("42 Birch Lane, unit 1420") == 4
    assert s2s.guard_violation("I can reach you at 3 1 2 5 5 5 0", False) == "phone_number"
    assert s2s.guard_violation("Great, so I've booked the sink for today", False) == "false_booking"
    assert s2s.guard_violation("Okay, you're all set for today around 3", False) == "false_booking"
    assert s2s.guard_violation("Okay, you're all set for today around 3", True) is None
    assert s2s.guard_violation("I've put in the request, and the owner will call you to confirm it.", False) is None
    assert s2s.guard_violation("Is that all set?", False) is None
    assert s2s.guard_violation("Sorry, we're booked up this week.", False) is None


def test_book_result_spells_out_the_line():
    call = _call()
    call.slot_words = {"2026-12-02T21:11:00Z": "today around 3 in the afternoon"}
    r = {"status": "pending", "message": "No owner-approved diagnostic fee is configured."}
    call.book_result(r, "2026-12-02T21:11:00Z")
    assert r["say"] == "I've put in the request for today around 3 in the afternoon, and the owner will call you to confirm it."
    assert "Never say" in r["message"] and "diagnostic" not in r["message"] and not call.booked_confirmed
    call.callback_said = True
    r = {"status": "pending"}
    call.book_result(r, "unknown")
    assert r["say"] == "I've put in the request for that time; the owner confirms it."
    r = {"status": "confirmed"}
    call.book_result(r, "2026-12-02T21:11:00Z")
    assert r["say"] == "You're booked for today around 3 in the afternoon." and call.booked_confirmed


class _Api:
    def __init__(self, answer):
        self.answer = answer
        self.calls = []

    async def run_tool(self, path, call_id, args):
        self.calls.append((path, args))
        return dict(self.answer)


class _Params:
    def __init__(self, args):
        self.arguments = args
        self.tool_call_id = "t1"
        self.result = None

    async def result_callback(self, result, properties=None):
        self.result = result


def test_tool_answers_say_when_the_number_was_never_asked():
    async def go():
        call = _call()
        call.api = _Api({"status": "pending", "message": "x"})
        spec = baseline.ToolSpec(name="book_slot", description="", parameters={}, path="/tools/book")
        p = _Params({"slot_start": "2026-12-02T21:11:00Z", "address": "42 Birch Lane"})
        await call.handler(spec)(p)
        assert "not_asked_yet" in p.result and p.result["say"].startswith("I've put in the request")
        await call.on_user_line("Yeah, this number's good.")
        p = _Params({"slot_start": "2026-12-02T21:11:00Z"})
        await call.handler(spec)(p)
        assert "not_asked_yet" not in p.result

    asyncio.run(go())


def test_otto_asking_about_the_number_counts():
    async def go():
        call = _call()
        call.post = lambda role, text: None
        await call.on_assistant_line("Thanks, Sam, is the number you're calling from the best one to reach you?")
        assert call.number_checked

    asyncio.run(go())


class _Llm:
    def __init__(self):
        self.notes = []

    async def silent_note(self, text):
        self.notes.append(text)
        return True


def test_callback_note_once_and_two_question_note():
    async def go():
        call = _call()
        call.post = lambda role, text: None
        call.llm = _Llm()
        await call.on_assistant_line("I've put in the request, and the owner will call you to confirm it.")
        await asyncio.sleep(0)
        await call.on_assistant_line("Got it. And the owner will call you back today.")
        await asyncio.sleep(0)
        assert call.llm.notes.count(s2s.CALLBACK_SAID_NOTE) == 1
        await call.on_assistant_line("Do you have pets? And what's the address there?")
        await asyncio.sleep(0)
        assert s2s.TWO_QUESTIONS_NOTE in call.llm.notes

    asyncio.run(go())


def test_notes_wait_while_the_model_is_talking():
    async def go():
        call = _call()
        call.llm = _Llm()
        call.responding = True
        call.queue_note("(note)")
        await asyncio.sleep(0)
        assert call.llm.notes == []
        call.responding = False
        await call.flush_notes()
        assert call.llm.notes == ["(note)"]

    asyncio.run(go())


def test_model_tap_cuts_a_phone_number_and_asks_again(monkeypatch):
    from pipecat.frames.frames import LLMFullResponseEndFrame, LLMFullResponseStartFrame, TextType, TTSAudioRawFrame, TTSTextFrame
    from pipecat.processors.frame_processor import FrameDirection, FrameProcessor

    async def noop(self, frame, direction):
        return None

    monkeypatch.setattr(FrameProcessor, "process_frame", noop)

    async def go():
        call = _call()
        owed = []
        call.owe_correction = lambda why: owed.append(why)
        call.llm = _Llm()
        tap = s2s.ModelTap(call)
        pushed = []

        async def push(frame, direction=FrameDirection.DOWNSTREAM):
            pushed.append(type(frame).__name__)

        tap.push_frame = push
        down = FrameDirection.DOWNSTREAM
        audio = TTSAudioRawFrame(audio=b"\x00\x00" * 240, sample_rate=24000, num_channels=1)
        await tap.process_frame(LLMFullResponseStartFrame(), down)
        await tap.process_frame(audio, down)
        await tap.process_frame(TTSTextFrame("Sure, I'll have them call ", text_type=TextType.SENTENCE), down)
        await tap.process_frame(TTSTextFrame("three one two, five five five, zero", text_type=TextType.SENTENCE), down)
        assert "InterruptionFrame" in pushed and call.guard_hits == ["phone_number"]
        n = len(pushed)
        await tap.process_frame(audio, down)
        await tap.process_frame(TTSTextFrame(" one three zero.", text_type=TextType.SENTENCE), down)
        assert len(pushed) == n  # the rest of the reply never reaches the caller
        await tap.process_frame(LLMFullResponseEndFrame(), down)
        assert owed == ["phone_number"]

    asyncio.run(go())


def test_call_metrics_carry_the_first_audio_median():
    m = S2SMetrics()
    for ms in (900, 1200, 1500):
        end = time.monotonic()
        m.reply_started(end)
        m.current.model_audio = end + ms / 1000
    m.close()
    out = m.first_audio_summary()
    assert out["timed_turns"] == 3 and 1150 <= out["model_first_audio_median_ms"] <= 1250


def test_closing_lines_count_as_goodbyes():
    for line in ("Thanks for calling, have a wonderful day.", "Have a great rest of your day, bye now.", "Thanks for calling North Star.", "Take care!"):
        assert s2s.GOODBYE.search(line), line
    assert not s2s.GOODBYE.search("I'll take care of that for you.")
    assert s2s.guard_violation("Just wanted to make sure you're all set.", False) is None
    assert s2s.guard_violation("Okay, you're all set for today around 3.", False) == "false_booking"


def test_no_check_in_after_the_goodbye():
    async def go():
        call = _call()
        call.settings.silence_reprompt_s = 0.3
        ended = []

        async def end_call(reason, line):
            ended.append(reason)
            call.ending = True

        call.end_call = end_call
        call.post = lambda role, text: None
        call.replies_started = 1
        await call.on_assistant_line("Thanks for calling, have a wonderful day.")
        call._hangup.cancel()
        call.reply_ended_at = call.bot_stopped_at = time.monotonic() - 5
        call.metrics.started = time.monotonic() - 10
        await asyncio.wait_for(call.idle_watch(), 3)
        assert ended == ["agent_goodbye"] and call.idle_count == 0

    asyncio.run(go())


def test_tool_answer_carries_what_this_reply_already_said():
    async def go():
        call = _call()
        call.api = _Api({"status": "pending"})
        call.responding = True
        call.reply_text = "I've put in the request for today around 4, do you have any pets?"
        spec = baseline.ToolSpec(name="book_slot", description="", parameters={}, path="/tools/book")
        p = _Params({"slot_start": "x"})
        await call.handler(spec)(p)
        assert p.result["already_said_this_turn"].startswith("I've put in the request") and "Never repeat" in p.result["note"]

    asyncio.run(go())
