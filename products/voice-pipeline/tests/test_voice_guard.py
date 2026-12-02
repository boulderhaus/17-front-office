import time

from bot.state import CallState
from bot.voice_guard import DEAD_AIR_S, VOICE_TIMEOUT_S, decide


def pending_state(age: float, audio_age: float | None = None, error: bool = False) -> CallState:
    now = time.monotonic()
    s = CallState()
    s.voice_pending = ["Tomorrow between eight and ten."]
    s.voice_pending_since = now - age
    s.voice_pending_first = now - age
    s.last_output_audio_mono = now - audio_age if audio_age is not None else 0.0
    s.voice_error = error
    return s


def test_nothing_pending_nothing_to_do():
    assert decide(CallState(), 0, False).action is None


def test_waits_before_acting():
    assert decide(pending_state(0.5, audio_age=0.5), 0, False).action is None


def test_retry_then_switch_then_fallback():
    s = pending_state(VOICE_TIMEOUT_S + 0.1, audio_age=VOICE_TIMEOUT_S + 0.1)
    assert decide(s, 0, False).action == "retry"
    assert decide(s, 1, False).action == "switch"
    assert decide(s, 1, True).action is None
    late = pending_state(DEAD_AIR_S + 0.1, audio_age=DEAD_AIR_S + 0.1)
    assert decide(late, 1, True).action == "fallback"


def test_error_acts_at_once():
    assert decide(pending_state(0.1, audio_age=0.1, error=True), 0, False).action == "retry"


def test_audio_flowing_is_fine():
    s = pending_state(3.0, audio_age=0.1)
    s.voice_pending_since = time.monotonic() - 0.2  # refreshed by audio
    assert decide(s, 0, False).action is None


def test_ending_call_ignored():
    s = pending_state(10, audio_age=10)
    s.ending = True
    assert decide(s, 0, False).action is None


def test_queued_behind_playing_audio_is_not_dead():
    s = pending_state(2.0, audio_age=2.0)
    s.playout_until_mono = time.monotonic() + 0.5  # earlier audio still playing
    assert decide(s, 0, False).action is None
