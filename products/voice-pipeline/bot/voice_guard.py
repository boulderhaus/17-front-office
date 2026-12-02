"""Dead-voice watchdog.

The voice can fail in ways no error reports: a socket that closes mid-reply, an
unusable service, text accepted and never spoken. VoiceTap (just before the
voice) notes every line sent and any error the voice reports; VoiceOut notes the
audio that comes back. The session's watchdog then:

- no audio within VOICE_TIMEOUT_S of text being sent (or an error): reconnect the
  same voice once and resend what wasn't spoken;
- still nothing: switch the call to the Telnyx voice and resend;
- no audio at all reaching the caller for DEAD_AIR_S while a reply is pending:
  the fallback line through whatever voice works, post the call end, hang up.
"""

from __future__ import annotations

import time
from dataclasses import dataclass

from loguru import logger
from pipecat.frames.frames import AggregatedTextFrame, ErrorFrame, Frame, TTSSpeakFrame
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor

from .state import CallState

VOICE_TIMEOUT_S = 1.5
DEAD_AIR_S = 4.0


class VoiceTap(FrameProcessor):
    def __init__(self, state: CallState, **kwargs):
        super().__init__(**kwargs)
        self._state = state

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        s = self._state
        if direction == FrameDirection.DOWNSTREAM and isinstance(frame, (AggregatedTextFrame, TTSSpeakFrame)) and frame.text.strip():
            if not s.voice_pending:
                s.voice_pending_since = time.monotonic()
                s.voice_pending_first = s.voice_pending_since
                s.voice_audio_since_pending = False
            s.voice_pending.append(frame.text)
        elif direction == FrameDirection.UPSTREAM and isinstance(frame, ErrorFrame):
            if time.monotonic() >= s.voice_error_ignore_until:
                s.voice_error = True
                logger.warning("voice reported an error")
        await self.push_frame(frame, direction)


@dataclass
class VoiceDecision:
    action: str | None  # None | "retry" | "switch" | "fallback"


def decide(state: CallState, attempts: int, switched: bool, now: float | None = None) -> VoiceDecision:
    """Pure: what the watchdog should do now."""
    now = time.monotonic() if now is None else now
    if not state.voice_pending or state.ending:
        return VoiceDecision(None)
    # The voice holds new text until the audio before it has played, so time runs
    # from whichever is later: the text, the last audio, or the end of playout.
    playing_until = state.playout_until_mono
    last_audio = max(state.voice_pending_first, state.last_output_audio_mono, playing_until)
    if now - last_audio >= DEAD_AIR_S:
        return VoiceDecision("fallback")
    stalled = state.voice_error or now - max(state.voice_pending_since, playing_until) >= VOICE_TIMEOUT_S
    if not stalled:
        return VoiceDecision(None)
    if attempts == 0:
        return VoiceDecision("retry")
    if not switched:
        return VoiceDecision("switch")
    return VoiceDecision(None)
