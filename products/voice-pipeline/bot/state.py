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
    hold_played_this_response: bool = False
    speech_onset_mono: float = 0.0
    expects: str | None = None
    tool_result_pending_reply: bool = False
    tool_running: bool = False
    # Ending
    ending: bool = False
    end_reason: str = ""

    def elapsed(self) -> float:
        return time.monotonic() - self.started_mono
