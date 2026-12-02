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
turns early flushes off for the rest of the call (voice v5: end-of-reply flushes
only), and a refused end-of-reply flush is sent again after a pause, so the reply
is spoken late rather than never.
"""

from __future__ import annotations

import asyncio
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
# Voice v5: a refused end-of-reply flush is sent again after these pauses (its
# text would otherwise never be spoken), and early flushes stay off for the call.
END_FLUSH_RETRY_S = (0.8, 1.6, 3.2, 6.4)


# Voice v6 (G8): a refused flush is remembered for the whole process for this long, so
# the next calls send each reply as one flush from the start instead of finding the
# limit again mid-call.
REFUSED_MEMORY_S = 600.0
_LAST_REFUSED = 0.0


def early_flushes_refused_recently(now: float | None = None) -> bool:
    now = time.monotonic() if now is None else now
    return bool(_LAST_REFUSED) and now - _LAST_REFUSED < REFUSED_MEMORY_S


class FlushingDeepgramTTSService(DeepgramTTSService):
    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        # Flushes sent and not yet answered, oldest first: "extra" (an early one) or
        # "end" (the end of a reply). Deepgram answers them in order, with Flushed or
        # a refusal warning.
        self._pending: deque[str] = deque()
        self._flush_times: deque[float] = deque()
        self._first_piece = True
        self._early_off = False
        self._retry_tasks: set[asyncio.Task] = set()
        self._end_retries = 0

    @property
    def _extra_flushes(self) -> int:
        return sum(1 for k in self._pending if k == "extra")

    # -- budget ---------------------------------------------------------------------

    def _used(self, now: float) -> int:
        while self._flush_times and now - self._flush_times[0] > WINDOW_S:
            self._flush_times.popleft()
        return len(self._flush_times)

    def may_flush_early(self, first_piece: bool, now: float | None = None) -> bool:
        now = time.monotonic() if now is None else now
        if self._early_off or early_flushes_refused_recently(now):
            return False
        used = self._used(now)
        # The end-of-reply flush must always fit: keep a margin for it.
        limit = FLUSH_BUDGET if first_piece else FLUSH_BUDGET - 4
        return used < limit

    async def flush_audio(self, context_id: str | None = None):
        if self._websocket:
            self._pending.append("end")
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
                self._pending.append("extra")
                await ws.send(json.dumps({"type": "Flush"}))
                self._flush_times.append(time.monotonic())
            yield None
        except Exception as e:  # noqa: BLE001 - reported like the base service does
            yield ErrorFrame(error=f"Unknown error occurred: {e}")

    async def on_audio_context_interrupted(self, context_id: str):
        # A Clear drops what was buffered; outstanding flush acks may never come.
        self._pending.clear()
        self._first_piece = True
        for task in list(self._retry_tasks):
            task.cancel()
        await super().on_audio_context_interrupted(context_id)

    async def _retry_end_flush(self) -> None:
        """A refused end-of-reply flush: its text is still buffered at Deepgram, so
        ask again after a pause rather than leave the caller in silence."""
        try:
            delay = END_FLUSH_RETRY_S[min(self._end_retries, len(END_FLUSH_RETRY_S) - 1)]
            self._end_retries += 1
            await asyncio.sleep(delay)
            if self._websocket and self._websocket.state is not State.CLOSED:
                self._pending.append("end")
                self._flush_times.append(time.monotonic())
                await self._get_websocket().send(json.dumps({"type": "Flush"}))
                logger.info("voice: refused end-of-reply flush sent again")
        except asyncio.CancelledError:
            pass
        except Exception as e:  # noqa: BLE001 - the dead-voice watchdog is the backstop
            logger.warning(f"voice: flush retry failed: {type(e).__name__}")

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
            which = self._pending.popleft() if self._pending else "end"
            if which == "extra":
                return  # a piece is done, the reply goes on
            self._end_retries = 0
            ctx_id = self.get_active_audio_context_id()
            await self.append_to_audio_context(ctx_id, TTSStoppedFrame(context_id=ctx_id))
            await self.remove_audio_context(ctx_id)
        elif kind == "Warning":
            text = msg.get("warn_msg") or msg.get("description") or "unknown"
            logger.warning(f"{self} warning: {text}")
            if "flush" in text.lower():
                global _LAST_REFUSED
                _LAST_REFUSED = time.monotonic()
                which = self._pending.popleft() if self._pending else None
                if not self._early_off:
                    self._early_off = True
                    logger.warning("voice: a flush was refused: early flushes off for the rest of the call (end-of-reply flushes only)")
                if which == "end":
                    task = asyncio.ensure_future(self._retry_end_flush())
                    self._retry_tasks.add(task)
                    task.add_done_callback(self._retry_tasks.discard)

    async def _receive_messages(self):
        async for message in self._get_websocket():
            await self.handle_message(message)

    async def cleanup(self):
        for task in list(self._retry_tasks):
            task.cancel()
        await super().cleanup()
