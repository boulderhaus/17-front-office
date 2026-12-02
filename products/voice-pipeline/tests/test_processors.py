import asyncio
from bot.ambient import room_tone
from bot.processors import ack_allowed, caller_asked_question
from bot.state import CallState
import random


def test_ack_rules():
    s = CallState(last_user_text="my sink is leaking under the cabinet")
    assert not ack_allowed("tools_only", s, True)
    assert not ack_allowed("off", s, True)
    assert ack_allowed("on", s, True)
    assert not ack_allowed("on", s, False)
    for text in ("yes", "Nope.", "When can you come?", "what time do you open"):
        assert not ack_allowed("on", CallState(last_user_text=text), True), text
    assert not ack_allowed("on", CallState(last_user_text="it's flooding", emergency_active=True), True)


def test_question_detection():
    assert caller_asked_question("Can you come today")
    assert caller_asked_question("tomorrow?")
    assert not caller_asked_question("the sink is leaking")


def test_room_tone_is_faint():
    tone = room_tone(8000, -52.0, [0.0], random.Random(1))
    peak = max(abs(s) for s in tone)
    assert 0 < peak < 400


def test_level_meter_and_floor():
    import array
    import time

    from bot.processors import level_db, smooth_db

    loud = array.array("h", [8000, -8000] * 80).tobytes()
    quiet = array.array("h", [30, -30] * 80).tobytes()
    assert -15 < level_db(loud) < -10
    assert level_db(quiet) < -60
    assert smooth_db(-60, -10) + 60 > -10 - smooth_db(-10, -60)  # rises faster than it falls
    s = CallState()
    s.last_loud_mono = time.monotonic()
    assert s.caller_voiced_now()
    s.last_loud_mono = time.monotonic() - 0.5
    assert not s.caller_voiced_now()


async def test_one_sec_only_before_lookups():
    from bot.acks import HOLD_LINES, AckLibrary
    from bot.metrics import CallMetrics
    from bot.processors import HOLD_TOOLS, VoiceOut

    lib = AckLibrary(voice_key="t", renderer=None, cache_dir=None)  # type: ignore[arg-type]
    lib.clips = {t: b"\x00\x01" * 800 for t in HOLD_LINES}
    played = []
    vo = VoiceOut(CallState(), lib, CallMetrics())

    async def fake_push(frame, direction=None):
        played.append(frame)

    vo.push_frame = fake_push
    for name in ("save_intake", "triage_call", "mark_spam_call"):
        assert not await vo.play_hold([name])
    assert played == []
    assert "check_availability" in HOLD_TOOLS and "check_service_area" in HOLD_TOOLS
    assert await vo.play_hold(["check_service_area"])
    assert len(played) == 1


def test_goodbye_blocks_new_turns():
    s = CallState(hang_up_after_reply=True)
    assert s.closing()


async def test_hold_skipped_when_the_lookup_beats_the_delay():
    """Voice v2: "one sec" only if the lookup is still running HOLD_DELAY_S after it started."""
    from bot.acks import HOLD_LINES, AckLibrary
    from bot.metrics import CallMetrics
    from bot.processors import VoiceOut

    lib = AckLibrary(voice_key="t", renderer=None, cache_dir=None)  # type: ignore[arg-type]
    lib.clips = {t: b"\x00\x01" * 800 for t in HOLD_LINES}
    played = []
    state = CallState(tool_running=True)
    vo = VoiceOut(state, lib, CallMetrics())

    async def fake_push(frame, direction=None):
        played.append(frame)

    vo.push_frame = fake_push

    async def result_back():
        await asyncio.sleep(0.01)
        state.tool_running = False

    asyncio.get_running_loop().create_task(result_back())
    assert not await vo.play_hold(["check_availability"], delay_s=0.05)
    assert played == []
    state.tool_running = True
    assert await vo.play_hold(["check_availability"], delay_s=0.02, second_after_s=0)
    assert len(played) == 1


def _voice_out(state):
    from bot.acks import HOLD_LINES, AckLibrary
    from bot.metrics import CallMetrics
    from bot.processors import VoiceOut

    lib = AckLibrary(voice_key="t", renderer=None, cache_dir=None)  # type: ignore[arg-type]
    lib.clips = {t: t.encode() * 50 for t in HOLD_LINES}
    played = []
    vo = VoiceOut(state, lib, CallMetrics())

    async def fake_push(frame, direction=None):
        played.append(frame.audio)

    vo.push_frame = fake_push
    return vo, played


async def test_hold_never_plays_over_the_caller():
    """Review finding: the delayed clip played over a caller who started talking in the 300 ms hold."""
    state = CallState(tool_running=True)
    vo, played = _voice_out(state)

    async def caller_talks():
        await asyncio.sleep(0.01)
        state.user_turn_open = True

    asyncio.get_running_loop().create_task(caller_talks())
    assert not await vo.play_hold(["check_service_area"], delay_s=0.05, second_after_s=0)
    assert played == []
    # Interrupted since the lookup started: no clip either.
    state.user_turn_open = False

    async def interrupt():
        await asyncio.sleep(0.01)
        from pipecat.frames.frames import InterruptionFrame
        from pipecat.processors.frame_processor import FrameDirection

        vo._interrupted_at = __import__("time").monotonic()

    asyncio.get_running_loop().create_task(interrupt())
    assert not await vo.play_hold(["check_service_area"], delay_s=0.05, second_after_s=0)
    assert played == []


async def test_calendar_gets_a_long_stall_and_a_second_different_one_when_slow():
    from bot.acks import HOLD_CLASSES

    state = CallState(tool_running=True)
    vo, played = _voice_out(state)
    assert await vo.play_hold(["check_availability"], delay_s=0.0, second_after_s=0.02)
    assert len(played) == 2
    first, second = (p.decode()[: p.decode().index(".") + 1] for p in played)
    assert first in HOLD_CLASSES["hold_long"] and second in HOLD_CLASSES["thinking"]
    # A quick area check gets the short class, and every class has six wordings or more.
    state2 = CallState(tool_running=True)
    vo2, played2 = _voice_out(state2)
    assert await vo2.play_hold(["check_service_area"], second_after_s=0)
    assert played2[0].decode()[: played2[0].decode().index(".") + 1] in HOLD_CLASSES["hold_short"]
    assert all(len(set(v)) >= 6 for v in HOLD_CLASSES.values())


def test_long_silences_inside_the_voice_are_cut_to_a_beat():
    import array

    from bot.processors import LEAD_SILENCE_S, MAX_PAUSE_S, squeeze_silence

    rate = 8000

    def tone(s):
        return array.array("h", [3000 if i % 2 else -3000 for i in range(int(rate * s))]).tobytes()

    def quiet(s):
        return b"\x00\x00" * int(rate * s)

    held: list[bytes] = []
    # 0.14 s of leading silence, speech, a 0.45 s gap, speech, 0.3 s of trailing silence.
    out, voiced = squeeze_silence(quiet(0.14) + tone(0.2) + quiet(0.45) + tone(0.2) + quiet(0.3), rate, held, False)
    secs = len(out) / (2 * rate)
    assert voiced and abs(secs - (LEAD_SILENCE_S + 0.2 + MAX_PAUSE_S + 0.2)) < 0.011
    # The trailing silence is held, not sent (it goes when the reply ends).
    assert len(held) == 30
    # A natural comma pause is left as it is.
    held.clear()
    out, _ = squeeze_silence(tone(0.1) + quiet(0.15) + tone(0.1), rate, held, True)
    assert len(out) == len(tone(0.1) + quiet(0.15) + tone(0.1))


def _tap(state, lines, extended):
    from bot.processors import CallerTap

    async def on_line(text):
        lines.append(text)

    async def on_ext(old, new):
        extended.append((old, new))

    tap = CallerTap(state, on_line, on_ext)
    pushed = []

    async def push(frame, direction=None):
        pushed.append(frame)

    tap.push_frame = push
    return tap, pushed


async def test_review_s2_a_longer_final_replaces_the_committed_partial_once():
    """S2: the silence fallback committed "I smell"; Flux's final says "I smell gas"."""
    from pipecat.frames.frames import TranscriptionFrame
    from pipecat.processors.frame_processor import FrameDirection

    state = CallState()
    lines, extended = [], []
    tap, pushed = _tap(state, lines, extended)
    await tap.commit("I smell")
    assert lines == ["I smell"]
    await tap.process_frame(TranscriptionFrame(text="I smell gas.", user_id="", timestamp="t"), FrameDirection.DOWNSTREAM)
    assert extended == [("I smell", "I smell gas.")]
    assert lines == ["I smell"]  # no second user line, no new turn
    assert sum(isinstance(f, TranscriptionFrame) for f in pushed) == 1
    # The same words again are dropped outright (no duplicate post).
    state2 = CallState()
    lines2, ext2 = [], []
    tap2, pushed2 = _tap(state2, lines2, ext2)
    await tap2.commit("Tuesday afternoon works")
    await tap2.process_frame(TranscriptionFrame(text="Tuesday afternoon works.", user_id="", timestamp="t"), FrameDirection.DOWNSTREAM)
    assert lines2 == ["Tuesday afternoon works"] and ext2 == []


async def test_review_s2_session_replaces_the_line_everywhere_and_runs_the_danger_check():
    from pipecat.processors.aggregators.llm_context import LLMContext

    from bot.config import Settings
    from bot.pipeline import CallSession

    s = CallSession(settings=Settings(), api=None, control=None, call_id="v3:c", from_number="unknown", to_number="+15550100222")  # type: ignore[arg-type]
    s.context = LLMContext(messages=[{"role": "user", "content": "I smell"}])
    s.transcript.add("user", "I smell")
    await s.on_line_extended("I smell", "I smell gas in the kitchen")
    assert s.transcript.messages[-1]["content"] == "I smell gas in the kitchen"
    assert s.context.get_messages()[-1]["content"] == "I smell gas in the kitchen"
    assert s._utterances.qsize() == 1
    assert any(not t.done() for t in s._tasks)  # the local safety backstop is armed
    for t in s._tasks:
        t.cancel()
