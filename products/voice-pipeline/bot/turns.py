"""When a caller's speech should cut the bot off.

Flux proposes a turn start at the first sound. While the bot is quiet that opens
the turn at once. While the bot is talking, a one- or two-word backchannel
("mhm", "yeah okay") must not stop it, so the turn opens only once the words so
far are real speech: two recognised words that aren't a backchannel. Real
speech therefore interrupts on Flux's first interim words; "mhm" and noise
that Flux can't turn into words never do.
"""

from __future__ import annotations

import time

from loguru import logger
from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    Frame,
    InterimTranscriptionFrame,
    ProposedUserStartedSpeakingFrame,
    TranscriptionFrame,
    UserStartedSpeakingFrame,
    VADUserStartedSpeakingFrame,
)
from pipecat.turns.user_start.base_user_turn_start_strategy import BaseUserTurnStartStrategy

from .state import CallState
from .style import is_backchannel, word_count

BARGE_IN_MIN_WORDS = 2


def is_real_speech(text: str) -> bool:
    """Enough to cut the bot off (contract A3): two recognised words, not a backchannel."""
    return word_count(text) >= BARGE_IN_MIN_WORDS and not is_backchannel(text)


class BackchannelAwareStartStrategy(BaseUserTurnStartStrategy):
    def __init__(self, state: CallState, **kwargs):
        super().__init__(enable_interruptions=True, **kwargs)
        self._state = state
        self._pending = False

    @property
    def resolves_proposed_turn_start_frames(self) -> bool:
        return True

    async def handle_user_turn_started(self):
        self._pending = False
        self._state.user_turn_open = True

    async def handle_user_turn_stopped(self):
        self._pending = False
        self._state.user_turn_open = False

    async def process_frame(self, frame: Frame):
        if isinstance(frame, BotStartedSpeakingFrame):
            self._state.bot_speaking = True
        elif isinstance(frame, BotStoppedSpeakingFrame):
            self._state.bot_speaking = False
            if self._pending and self._state.caller_speaking:
                await self._open("bot finished while caller talking")
            self._pending = self._pending and self._state.caller_speaking
        elif isinstance(frame, ProposedUserStartedSpeakingFrame):
            if self._state.bot_speaking:
                self._pending = True
                self._state.speech_onset_mono = time.monotonic()
                logger.info("caller sound while bot speaking: waiting for real words")
            else:
                await self._open("caller started")
        elif isinstance(frame, VADUserStartedSpeakingFrame):
            # Sustained voice (the VAD's start_secs, longer than a "mhm") while the
            # bot talks: cut it off without waiting for words (contract A3).
            if self._state.bot_speaking and not self._state.user_turn_open:
                if not self._state.speech_onset_mono:
                    self._state.speech_onset_mono = time.monotonic() - (frame.start_secs or 0)
                await self._open("sustained voice over bot")
        elif isinstance(frame, UserStartedSpeakingFrame):
            await self.report_user_turn_started(enable_interruptions=False, enable_user_speaking_frames=False)
        elif isinstance(frame, InterimTranscriptionFrame) and self._pending:
            if is_real_speech(frame.text):
                await self._open("caller talking over bot")
        elif isinstance(frame, TranscriptionFrame) and self._pending:
            # A finished utterance (backchannels never get here: CallerTap keeps them).
            if frame.text.strip() and not is_backchannel(frame.text):
                await self._open("caller finished a line over the bot")
            else:
                self._pending = False

    async def _open(self, why: str):
        self._pending = False
        logger.info(f"turn start: {why}")
        await self.report_user_turn_started()
