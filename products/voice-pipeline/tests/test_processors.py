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
    assert await vo.play_hold(["check_availability"], delay_s=0.02)
    assert len(played) == 1
