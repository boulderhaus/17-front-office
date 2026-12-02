"""Per-call state shared by the call's processors. Plain data, one per call."""

from __future__ import annotations

import time
from dataclasses import dataclass, field


@dataclass
class CallState:
    call_id: str = ""
    started_mono: float = field(default_factory=time.monotonic)
    bot_speaking: bool = False
    user_turn_open: bool = False
    caller_speaking: bool = False  # Flux's own start/end of the caller's speech
    last_user_text: str = ""
    last_user_final_mono: float = 0.0
    emergency_active: bool = False
    emergency_level: str | None = None  # urgent, then life_safety (once per level)
    hang_up_after_reply: bool = False
    emergency_instruction: str | None = None
    emergency_reply_exempt: bool = False
    # Per bot reply
    ack_played_this_turn: bool = False
    reply_text_started: bool = False
    model_text_this_response: bool = False
    model_text_raw: str = ""
    hold_played_this_response: bool = False
    speech_onset_mono: float = 0.0
    # Rolling levels for the echo guard (dBFS), and when bot audio last went out.
    input_db: float = -90.0
    output_db: float = -90.0
    input_peak_db: float = -90.0
    output_peak_db: float = -90.0
    last_output_audio_mono: float = 0.0
    playout_until_mono: float = 0.0
    echo_rejections: int = 0
    echo_suspect: bool = False
    # Caller-side loudness: a slow noise-floor estimate and the last loud frame.
    noise_floor_db: float = -70.0
    last_loud_mono: float = 0.0
    held_turns: int = 0
    expects: str | None = None
    tool_result_pending_reply: bool = False
    tool_running: bool = False
    # Ending
    ending: bool = False
    end_reason: str = ""

    def caller_voiced_now(self, window_s: float = 0.2) -> bool:
        return time.monotonic() - self.last_loud_mono < window_s

    def bot_playing(self) -> bool:
        """Whether the phone is still playing bot audio. Audio is sent ahead of
        playout, so Pipecat's own speaking flag drops before the caller stops
        hearing the bot; this follows the playout clock instead."""
        return time.monotonic() < self.playout_until_mono

    def bot_audio_recent(self, tail_s: float = 0.4) -> bool:
        # The echo of the last bot audio arrives a little after it has played.
        return time.monotonic() < self.playout_until_mono + tail_s

    def elapsed(self) -> float:
        return time.monotonic() - self.started_mono
