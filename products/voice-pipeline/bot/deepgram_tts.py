"""Deepgram Aura over its websocket, with early flushes on a budget (voice v4, T4).

Aura buffers text until a Flush: probed Dec 2, a Speak with no Flush gave no audio
for 1.5 s; with a Flush the first audio came in 0.14 s. Pipecat flushes only when
the model's whole reply has ended, so on real call 4 a reply's pieces waited for its
end (TTS first byte 846 ms; 1-1.6 s silences inside replies). Flushing every piece
ran into Deepgram's flush limit about a minute into a harness call ("Rate limit
exceeded for flushes", then no audio), and the HTTP service took 365-600 ms to the
first byte per piece. So: the first piece of every reply is flushed at once (its
first audio in ~0.15 s), later pieces only while the call is well under the flush
budget (FLUSH_BUDGET per rolling minute, counting Pipecat's own end-of-reply
flushes); the rest go out with the end-of-reply flush. A flush Deepgram refuses
stops early flushes for a minute and is not waited for.
"""

from __future__ import annotations

import json
import time
from collections import deque

from loguru import logger
from pipecat.frames.frames import ErrorFrame, Frame, LLMFullResponseEndFrame, LLMFullResponseStartFrame, TTSAudioRawFrame, TTSSpeakFrame, TTSStoppedFrame
from pipecat.processors.frame_processor import FrameDirection
from pipecat.services.deepgram.tts import DeepgramTTSService
from websockets.protocol import State

FLUSH_BUDGET = 14
WINDOW_S = 60.0
BACKOFF_S = 60.0


class FlushingDeepgramTTSService(DeepgramTTSService):
    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self._extra_flushes = 0
        self._flush_times: deque[float] = deque()
        self._first_piece = True
        self._backoff_until = 0.0

    # -- budget ---------------------------------------------------------------------

    def _used(self, now: float) -> int:
        while self._flush_times and now - self._flush_times[0] > WINDOW_S:
            self._flush_times.popleft()
        return len(self._flush_times)

    def may_flush_early(self, first_piece: bool, now: float | None = None) -> bool:
        now = time.monotonic() if now is None else now
        if now < self._backoff_until:
            return False
        used = self._used(now)
        # The end-of-reply flush must always fit: keep a margin for it.
        limit = FLUSH_BUDGET if first_piece else FLUSH_BUDGET - 4
        return used < limit

    async def flush_audio(self, context_id: str | None = None):
        self._flush_times.append(time.monotonic())
        await super().flush_audio(context_id)

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        if isinstance(frame, (LLMFullResponseStartFrame, TTSSpeakFrame)):
            self._first_piece = True
        await super().process_frame(frame, direction)
        if isinstance(frame, LLMFullResponseEndFrame):
            self._first_piece = True

    # -- speaking -------------------------------------------------------------------

    async def run_tts(self, text: str, context_id: str):
        try:
            if not self._websocket or self._websocket.state is State.CLOSED:
                await self._connect()
            ws = self._get_websocket()
            await ws.send(json.dumps({"type": "Speak", "text": text}))
            first, self._first_piece = self._first_piece, False
            if self.may_flush_early(first):
                await ws.send(json.dumps({"type": "Flush"}))
                self._flush_times.append(time.monotonic())
                self._extra_flushes += 1
            yield None
        except Exception as e:  # noqa: BLE001 - reported like the base service does
            yield ErrorFrame(error=f"Unknown error occurred: {e}")

    async def on_audio_context_interrupted(self, context_id: str):
        # A Clear drops what was buffered; outstanding flush acks may never come.
        self._extra_flushes = 0
        self._first_piece = True
        await super().on_audio_context_interrupted(context_id)

    async def handle_message(self, message) -> None:
        """One websocket message: audio, a Flushed (which may end the reply), a warning."""
        if isinstance(message, bytes):
            ctx_id = self.get_active_audio_context_id()
            await self.append_to_audio_context(ctx_id, TTSAudioRawFrame(message, self.sample_rate, 1, context_id=ctx_id))
            return
        try:
            msg = json.loads(message)
        except json.JSONDecodeError:
            logger.error("Invalid JSON message from Deepgram TTS")
            return
        kind = msg.get("type")
        if kind == "Flushed":
            if self._extra_flushes > 0:
                self._extra_flushes -= 1
                return  # a piece is done, the reply goes on
            ctx_id = self.get_active_audio_context_id()
            await self.append_to_audio_context(ctx_id, TTSStoppedFrame(context_id=ctx_id))
            await self.remove_audio_context(ctx_id)
        elif kind == "Warning":
            text = msg.get("warn_msg") or msg.get("description") or "unknown"
            logger.warning(f"{self} warning: {text}")
            if "flush" in text.lower() and self._extra_flushes > 0:
                # Refused: no ack will come for it. Early flushes rest for a while.
                self._extra_flushes -= 1
                self._backoff_until = time.monotonic() + BACKOFF_S

    async def _receive_messages(self):
        async for message in self._get_websocket():
            await self.handle_message(message)
