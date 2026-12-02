"""T1: Flux is fed real-time silence when inbound audio stops."""

import asyncio

from pipecat.frames.frames import InputAudioRawFrame
from pipecat.processors.frame_processor import FrameDirection

from bot.silence_feeder import SilenceFeeder


async def test_silence_is_fed_while_inbound_audio_pauses_and_stops_when_it_resumes():
    feeder = SilenceFeeder(gap_s=0.04)
    out = []

    async def push(frame, direction=FrameDirection.DOWNSTREAM):
        out.append(frame)

    feeder.push_frame = push
    feeder.create_task = lambda coro, *a, **k: asyncio.get_running_loop().create_task(coro)
    real = InputAudioRawFrame(audio=b"\x10\x00" * 160, sample_rate=8000, num_channels=1)
    await feeder.process_frame(real, FrameDirection.DOWNSTREAM)
    task = asyncio.get_running_loop().create_task(feeder._feed())
    await asyncio.sleep(0.25)  # ~200 ms of no media after the 40 ms grace
    fed = [f for f in out if isinstance(f, InputAudioRawFrame) and f is not real]
    assert 7 <= len(fed) <= 12, len(fed)  # real-time cadence, 20 ms frames
    assert all(f.audio == b"\x00\x00" * 160 and f.sample_rate == 8000 for f in fed)
    # Real frames resume: no more silence while they keep coming.
    before = len(out)
    for _ in range(5):
        await feeder.process_frame(real, FrameDirection.DOWNSTREAM)
        await asyncio.sleep(0.02)
    assert all(f is real for f in out[before:])
    assert feeder.gaps == 1 and feeder.longest_gap_s >= 0.2
    task.cancel()
