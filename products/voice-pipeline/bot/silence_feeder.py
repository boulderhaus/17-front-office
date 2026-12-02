"""Keep Flux fed while the caller is silent (voice v4, T1).

On real call 4 Pipecat's Flux watchdog logged "No audio received for 500 ms.
Sending silence to Flux" just before the first turn ended: when inbound media
stops (Telnyx can pause RTP while the caller is silent, and the stream can
stall), Flux has no audio after the speech and cannot finish the turn until
something feeds it. This sits between the transport input and Flux: when no
inbound audio frame has arrived for GAP_S, it sends real-time silence at the
stream's own cadence until real frames resume. Gaps are logged once per call
(the first) and in total at the end, so a real call shows whether Telnyx pauses.
"""

from __future__ import annotations

import asyncio
import time

from loguru import logger
from pipecat.frames.frames import CancelFrame, EndFrame, Frame, InputAudioRawFrame, StartFrame
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor

# 0.4 s, not 0.04: Telnyx frames arrive with jitter well over 40 ms, and Pipecat's own Flux watchdog covers long gaps.
GAP_S = 0.4
FRAME_S = 0.02


class SilenceFeeder(FrameProcessor):
    def __init__(self, gap_s: float = GAP_S, **kwargs):
        super().__init__(**kwargs)
        self._gap_s = gap_s
        self._last_real = 0.0
        self._rate = 8000
        self._channels = 1
        self._task: asyncio.Task | None = None
        self.fed_frames = 0
        self.gaps = 0
        self.longest_gap_s = 0.0
        self._in_gap_since = 0.0

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, InputAudioRawFrame):
            now = time.monotonic()
            if self._in_gap_since:
                gap = now - self._in_gap_since + self._gap_s
                self.longest_gap_s = max(self.longest_gap_s, gap)
                if self.gaps == 1:
                    logger.info(f"inbound audio paused {int(gap * 1000)} ms (first pause this call): fed silence to the recognizer")
                self._in_gap_since = 0.0
            self._last_real = now
            self._rate = frame.sample_rate or self._rate
            self._channels = frame.num_channels or 1
        elif isinstance(frame, StartFrame):
            await self.push_frame(frame, direction)
            self._task = self.create_task(self._feed())
            return
        elif isinstance(frame, (EndFrame, CancelFrame)):
            await self._stop()
        await self.push_frame(frame, direction)

    def silence(self) -> InputAudioRawFrame:
        samples = int(self._rate * FRAME_S) * self._channels
        return InputAudioRawFrame(audio=b"\x00\x00" * samples, sample_rate=self._rate, num_channels=self._channels)

    async def _feed(self):
        try:
            next_t = time.monotonic()
            while True:
                next_t += FRAME_S
                await asyncio.sleep(max(0.0, next_t - time.monotonic()))
                now = time.monotonic()
                if not self._last_real or now - self._last_real < self._gap_s:
                    continue
                if not self._in_gap_since:
                    self._in_gap_since = now
                    self.gaps += 1
                self.fed_frames += 1
                await self.push_frame(self.silence(), FrameDirection.DOWNSTREAM)
        except asyncio.CancelledError:
            pass

    async def _stop(self):
        if self._task and not self._task.done():
            self._task.cancel()
        if self.gaps:
            logger.info(f"inbound audio pauses this call: {self.gaps}, longest {int(self.longest_gap_s * 1000)} ms, {self.fed_frames} silent frames fed")
        else:
            logger.info("inbound audio never paused this call")

    async def cleanup(self):
        await self._stop()
        await super().cleanup()
