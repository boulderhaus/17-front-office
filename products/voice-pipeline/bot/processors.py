"""The call's own frame processors.

    transport.input -> stt -> CallerTap -> user aggregator -> llm
        -> StyleEnforcer -> tts -> VoiceOut -> transport.output -> assistant aggregator

CallerTap      caller's final lines: drops a backchannel said over the bot, hands
               each real line to the session (utterance post, transcript).
StyleEnforcer  the model's tokens through style.TurnShaper, clause by clause to the
               voice; at the cap it drops the rest and stops the model (contract A2).
VoiceOut       cached clips ("one sec" on tools; acknowledgements when ACK_MODE=on),
               speaking state, the stall watchdog's clock, per-turn timing.
"""

from __future__ import annotations

import asyncio
import re
import time
from collections.abc import Awaitable, Callable

from loguru import logger
from pipecat.frames.frames import (
    AggregatedTextFrame,
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    Frame,
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMTextFrame,
    MetricsFrame,
    OutputAudioRawFrame,
    ProposedUserStartedSpeakingFrame,
    ProposedUserStoppedSpeakingFrame,
    TranscriptionFrame,
    TTSAudioRawFrame,
    UserBackchannelFrame,
    UserStartedSpeakingFrame,
    UserStoppedSpeakingFrame,
)
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.utils.text.base_text_aggregator import TextType

from .acks import SAMPLE_RATE, AckLibrary
from .metrics import CallMetrics
from .state import CallState
from .style import TurnShaper, is_backchannel, is_yes_no

# An acknowledgement is suppressed when the real reply is ready within this (A4).
ACK_SUPPRESS_S = 0.35
_QUESTION_START = re.compile(r"^(?:who|what|when|where|why|how|which|can|could|do|does|did|is|are|will|would|should)\b", re.I)


def caller_asked_question(text: str) -> bool:
    t = text.strip()
    return t.endswith("?") or bool(_QUESTION_START.match(t))


def ack_allowed(mode: str, state: CallState, has_clips: bool) -> bool:
    """Contract A4: acknowledgements only in ACK_MODE=on, and never after a
    question, a yes or no, in an emergency, or while ending."""
    if mode != "on" or not has_clips:
        return False
    text = state.last_user_text
    return not (state.emergency_active or state.ending or is_yes_no(text) or caller_asked_question(text))


class CallerTap(FrameProcessor):
    def __init__(self, state: CallState, on_user_line: Callable[[str], Awaitable[None]], **kwargs):
        super().__init__(**kwargs)
        self._state = state
        self._on_user_line = on_user_line
        self._swallow_stop = False

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if direction == FrameDirection.DOWNSTREAM and isinstance(frame, TranscriptionFrame):
            text = frame.text or ""
            if not self._state.user_turn_open and is_backchannel(text):
                # Said over the bot and never opened a turn: keep talking.
                logger.info("backchannel ignored while bot speaking")
                self._swallow_stop = True
                await self.push_frame(UserBackchannelFrame(text=text, user_id=frame.user_id, timestamp=frame.timestamp), direction)
                return
            self._state.last_user_text = text
            self._state.last_user_final_mono = time.monotonic()
            await self.push_frame(frame, direction)
            if text.strip():
                await self._on_user_line(text)
            return
        if direction == FrameDirection.DOWNSTREAM and isinstance(frame, ProposedUserStartedSpeakingFrame):
            self._state.caller_speaking = True
        if direction == FrameDirection.DOWNSTREAM and isinstance(frame, ProposedUserStoppedSpeakingFrame):
            self._state.caller_speaking = False
            if self._swallow_stop:
                self._swallow_stop = False
                return
        await self.push_frame(frame, direction)


class StyleEnforcer(FrameProcessor):
    def __init__(self, state: CallState, metrics: CallMetrics, llm: FrameProcessor | None = None, comma_trim: bool = False, **kwargs):
        super().__init__(**kwargs)
        self._state = state
        self._cm = metrics
        self._llm = llm
        self.shaper = TurnShaper(comma_trim=comma_trim)
        self._closed = True  # the current response already ended (cap reached or end seen)

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, LLMFullResponseStartFrame):
            exempt = self._state.emergency_reply_exempt
            long_ok = self._state.tool_result_pending_reply
            self._state.emergency_reply_exempt = False
            self._state.tool_result_pending_reply = False
            self.shaper.start_turn(exempt=exempt, ack_played=self._state.ack_played_this_turn, long_ok=long_ok)
            self._closed = False
            await self.push_frame(frame, direction)
        elif isinstance(frame, LLMTextFrame):
            if self._closed:
                return
            self._cm.first_token(time.monotonic())
            for chunk in self.shaper.feed(frame.text):
                await self._speak(chunk)
            if self.shaper.done:
                await self._close(stop_model=True)
        elif isinstance(frame, LLMFullResponseEndFrame):
            if not self._closed:
                await self._close(stop_model=False, end_frame=frame)
        elif isinstance(frame, InterruptionFrame):
            self.shaper.interrupt()
            self._closed = True
            await self.push_frame(frame, direction)
        else:
            await self.push_frame(frame, direction)

    async def _close(self, *, stop_model: bool, end_frame: LLMFullResponseEndFrame | None = None):
        for chunk in self.shaper.finish():
            await self._speak(chunk)
        self._closed = True
        self._cm.spoken(self.shaper.words_spoken, self.shaper.rules)
        if self.shaper.rules:
            logger.info(f"enforcer rules={self.shaper.rules}")
        await self.push_frame(end_frame or LLMFullResponseEndFrame())
        if stop_model and self._llm is not None:
            # Cap reached: stop paying for tokens nobody will hear.
            try:
                await self._llm._start_interruption()
                logger.info("enforcer: cap reached, model generation stopped")
            except Exception as e:  # noqa: BLE001 - never fail the call over this
                logger.warning(f"enforcer: could not stop generation: {type(e).__name__}")

    async def _speak(self, chunk: str):
        self._state.reply_text_started = True
        out = AggregatedTextFrame(text=chunk, text_type=TextType.SENTENCE)
        out.append_to_context = True
        await self.push_frame(out)


class VoiceOut(FrameProcessor):
    def __init__(self, state: CallState, acks: AckLibrary | None, metrics: CallMetrics, ack_mode: str = "tools_only", **kwargs):
        super().__init__(**kwargs)
        self._state = state
        self._acks = acks
        self._cm = metrics
        self._ack_mode = ack_mode
        self._ack_task: asyncio.Task | None = None
        self._used_clips: set[str] = set()
        self.reply_audio_this_turn = False
        self.last_bot_stopped = 0.0
        self.last_bot_started = 0.0
        self.turn_end_listeners: list[Callable[[], None]] = []
        self.reply_audio_listeners: list[Callable[[], None]] = []

    # -- clips ---------------------------------------------------------------------

    async def _ack_after_delay(self):
        try:
            await asyncio.sleep(ACK_SUPPRESS_S)
            if self.reply_audio_this_turn or self._state.user_turn_open:
                return
            picked = self._acks.pick("ack", self._used_clips) if self._acks else None
            if not picked:
                return
            self._state.ack_played_this_turn = True
            self._cm.ack(time.monotonic())
            await self.push_frame(OutputAudioRawFrame(audio=picked[1], sample_rate=SAMPLE_RATE, num_channels=1))
        except asyncio.CancelledError:
            pass

    def _cancel_ack(self):
        if self._ack_task and not self._ack_task.done():
            self._ack_task.cancel()
        self._ack_task = None

    async def play_hold(self) -> bool:
        """'One sec' the moment a tool call starts, unless the model already said something."""
        s = self._state
        if self._ack_mode == "off" or s.reply_text_started or s.model_text_this_response or s.hold_played_this_response or s.ending or not self._acks:
            return False
        picked = self._acks.pick("hold", self._used_clips)
        if not picked:
            return False
        self._cancel_ack()
        s.hold_played_this_response = True
        self._cm.ack(time.monotonic())
        await self.push_frame(OutputAudioRawFrame(audio=picked[1], sample_rate=SAMPLE_RATE, num_channels=1))
        return True

    # -- frames --------------------------------------------------------------------

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        now = time.monotonic()
        if isinstance(frame, UserStoppedSpeakingFrame):
            self._cm.turn_ended(now, expects=self._state.expects)
            self._state.ack_played_this_turn = False
            self._state.reply_text_started = False
            self._state.hold_played_this_response = False
            self.reply_audio_this_turn = False
            self._cancel_ack()
            if ack_allowed(self._ack_mode, self._state, bool(self._acks and self._acks.clips)):
                self._ack_task = self.create_task(self._ack_after_delay())
            for cb in self.turn_end_listeners:
                cb()
        elif isinstance(frame, (UserStartedSpeakingFrame, InterruptionFrame)):
            self._cancel_ack()
            if isinstance(frame, InterruptionFrame) and self._state.bot_speaking and self._state.speech_onset_mono:
                self._cm.barge_in(int((now - self._state.speech_onset_mono) * 1000))
                self._state.speech_onset_mono = 0.0
        elif isinstance(frame, TTSAudioRawFrame):
            if not self.reply_audio_this_turn:
                self.reply_audio_this_turn = True
                self._cancel_ack()
                for cb in self.reply_audio_listeners:
                    cb()
            self._cm.reply_audio(now)
        elif isinstance(frame, MetricsFrame):
            self._cm.add(frame.data)
        elif isinstance(frame, BotStartedSpeakingFrame):
            self._state.bot_speaking = True
            self.last_bot_started = now
        elif isinstance(frame, BotStoppedSpeakingFrame):
            self._state.bot_speaking = False
            self.last_bot_stopped = now
        await self.push_frame(frame, direction)

    async def wait_quiet(self, since: float, quiet_s: float = 0.4, timeout: float = 15.0) -> None:
        """Wait until the bot has spoken after `since` and then been quiet for quiet_s."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if (
                not self._state.bot_speaking
                and self.last_bot_started > since
                and self.last_bot_stopped > self.last_bot_started
                and time.monotonic() - self.last_bot_stopped >= quiet_s
            ):
                return
            await asyncio.sleep(0.05)
        logger.warning("wait_quiet timed out")

    async def cleanup(self):
        self._cancel_ack()
        await super().cleanup()
