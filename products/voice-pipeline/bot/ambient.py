"""AMBIENT=room experiment (contract A6): a faint, continuous room tone mixed
under everything the call sends, so the line is never digitally dead between
turns. Off by default; nothing here is assumed to help until a listening test
says so."""

from __future__ import annotations

import array
import random

from pipecat.audio.mixers.base_audio_mixer import BaseAudioMixer
from pipecat.frames.frames import MixerControlFrame


def room_tone(n_samples: int, level_db: float, state: list[float], rng: random.Random) -> array.array:
    """Brown-ish noise (low-passed white) at about level_db dBFS RMS."""
    amp = 32767 * (10 ** (level_db / 20)) * 3.0
    out = array.array("h", [0] * n_samples)
    prev = state[0]
    for i in range(n_samples):
        prev = 0.97 * prev + 0.03 * rng.uniform(-1, 1)
        out[i] = int(max(-32768, min(32767, prev * amp)))
    state[0] = prev
    return out


class RoomToneMixer(BaseAudioMixer):
    def __init__(self, level_db: float = -52.0, seed: int | None = None):
        self._level_db = level_db
        self._rng = random.Random(seed)
        self._state = [0.0]

    async def start(self, sample_rate: int):
        pass

    async def stop(self):
        pass

    async def process_frame(self, frame: MixerControlFrame):
        pass

    async def mix(self, audio: bytes) -> bytes:
        samples = array.array("h", audio[: len(audio) - len(audio) % 2])
        tone = room_tone(len(samples), self._level_db, self._state, self._rng)
        for i in range(len(samples)):
            samples[i] = max(-32768, min(32767, samples[i] + tone[i]))
        return samples.tobytes()
