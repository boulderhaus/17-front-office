"""Render the synthetic caller's lines to 8 kHz mono WAVs, in a voice other than
the bot's: Telnyx TTS when TELNYX_API_KEY is set, else Cartesia (CARTESIA_API_KEY).
A "+" in a line is a mid-answer pause (PAUSE_S of silence between the parts).

    python -m tests.harness.gen_caller_audio OUT_DIR
"""

from __future__ import annotations

import asyncio
import sys
import wave
from pathlib import Path

import httpx
from pipecat.audio.utils import create_file_resampler

from bot.acks import trim_silence
from bot.config import Settings

from .scenarios import CALLER_VOICE, all_lines

# Cartesia "Corey - Supportive Buddy": a man's voice, unlike the bot's.
CALLER_CARTESIA_VOICE = "630ed21c-2c5c-41cf-9d82-10a7fd668370"
PAUSE_S = 0.9


async def _render(s: Settings, text: str) -> bytes:
    if s.telnyx_api_key:
        from bot.telnyx_tts import render_clip

        return await render_clip(api_key=s.telnyx_api_key, voice=CALLER_VOICE, text=text, sample_rate=16000)
    async with httpx.AsyncClient(timeout=20) as client:
        if s.tts_provider == "deepgram" and s.deepgram_api_key:
            # Aura "Orion": a man's voice, unlike the bot's.
            res = await client.post(
                "https://api.deepgram.com/v1/speak",
                params={"model": "aura-2-orion-en", "encoding": "linear16", "sample_rate": 16000, "container": "none"},
                headers={"Authorization": f"Token {s.deepgram_api_key}"},
                json={"text": text},
            )
            res.raise_for_status()
            return res.content
        res = await client.post(
            "https://api.cartesia.ai/tts/bytes",
            headers={"X-API-Key": s.cartesia_api_key, "Cartesia-Version": "2025-04-16"},
            json={
                "model_id": "sonic-3.6",
                "transcript": text,
                "voice": {"mode": "id", "id": CALLER_CARTESIA_VOICE},
                "output_format": {"container": "raw", "encoding": "pcm_s16le", "sample_rate": 16000},
            },
        )
        res.raise_for_status()
        return res.content


async def main(out_dir: Path) -> None:
    s = Settings.from_env()
    if not (s.telnyx_api_key or s.cartesia_api_key or s.deepgram_api_key):
        raise SystemExit("TELNYX_API_KEY, CARTESIA_API_KEY or DEEPGRAM_API_KEY missing")
    out_dir.mkdir(parents=True, exist_ok=True)
    resampler = create_file_resampler()
    for key, text in all_lines().items():
        path = out_dir / f"{key}.wav"
        if path.exists():
            continue
        pcm = b""
        for i, part in enumerate(text.split("+")):
            piece = trim_silence(await resampler.resample(await _render(s, part.strip()), 16000, 8000))
            pcm += (b"\x00\x00" * int(PAUSE_S * 8000) if i else b"") + piece
        with wave.open(str(path), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(8000)
            w.writeframes(pcm)
        print(f"{key}: {len(pcm) / 16000:.2f}s")


if __name__ == "__main__":
    asyncio.run(main(Path(sys.argv[1])))
