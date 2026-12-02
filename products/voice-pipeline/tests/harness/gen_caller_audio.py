"""Render the synthetic caller's lines with Telnyx TTS (a different voice from
the bot) to 8 kHz mono WAVs. Needs TELNYX_API_KEY in the environment.

    python -m tests.harness.gen_caller_audio OUT_DIR
"""

from __future__ import annotations

import asyncio
import sys
import wave
from pathlib import Path

from pipecat.audio.utils import create_file_resampler

from bot.acks import trim_silence
from bot.config import Settings
from bot.telnyx_tts import render_clip

from .scenarios import CALLER_VOICE, all_lines


async def main(out_dir: Path) -> None:
    s = Settings.from_env()
    if not s.telnyx_api_key:
        raise SystemExit("TELNYX_API_KEY missing")
    out_dir.mkdir(parents=True, exist_ok=True)
    resampler = create_file_resampler()
    for key, text in all_lines().items():
        path = out_dir / f"{key}.wav"
        if path.exists():
            continue
        pcm16k = await render_clip(api_key=s.telnyx_api_key, voice=CALLER_VOICE, text=text, sample_rate=16000)
        pcm = trim_silence(await resampler.resample(pcm16k, 16000, 8000))
        with wave.open(str(path), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(8000)
            w.writeframes(pcm)
        print(f"{key}: {len(pcm) / 16000:.2f}s")


if __name__ == "__main__":
    asyncio.run(main(Path(sys.argv[1])))
