"""The greeting within moments of the stream starting (voice v6, G1).

Real call 6: "greeting: first audio written 5309 ms after the stream started" (the
server's call start, clip rendering, building the services and the recognizer's
connection all came first), and the caller started talking into the silence.

- GreetingCache: each allow-listed shop's greeting wordings (the server's
  /pipeline/greetings, by the number callers dial), rendered once per voice to
  8 kHz PCM. Warmed at service start and again after each call.
- EarlyGreeting: plays one straight to Telnyx over the call's websocket the moment
  the stream starts (a cached render), or as soon as one can be rendered; the
  rest of the call is built meanwhile. It is cut with a Telnyx clear if the caller
  talks over it, and never restarted.
- PumpedWebSocket: one reader of the call's websocket from stream start. Inbound
  messages are queued for Pipecat's transport (nothing the caller says early is
  lost: the recognizer gets it once it is connected), and while the greeting plays
  and the pipeline isn't listening yet, the caller's level is watched so talking
  over the greeting stops it.
"""

from __future__ import annotations

import array
import asyncio
import base64
import hashlib
import json
import math
import random
import time
from collections.abc import Awaitable, Callable
from pathlib import Path

from loguru import logger
from pipecat.audio import g711

SAMPLE_RATE = 8000
FRAME_BYTES = SAMPLE_RATE // 50 * 2  # 20 ms of 16-bit PCM
# The caller talking over the greeting before the pipeline listens: this loud, this long.
BARGE_DBFS = -38.0
BARGE_S = 0.3

Renderer = Callable[[str], Awaitable[bytes]]


def level_dbfs(pcm: bytes) -> float:
    samples = array.array("h", pcm[: len(pcm) - len(pcm) % 2])
    if not samples:
        return -90.0
    rms = math.sqrt(sum(x * x for x in samples) / len(samples))
    return 20 * math.log10(rms / 32768) if rms > 0 else -90.0


class GreetingCache:
    """Greeting wordings by called number, and their renders by (voice, text)."""

    def __init__(self, cache_dir: str | Path):
        self.dir = Path(cache_dir)
        self.variants: dict[str, list[str]] = {}
        self.audio: dict[tuple[str, str], bytes] = {}
        self._lock = asyncio.Lock()

    def _path(self, voice_key: str, text: str) -> Path:
        digest = hashlib.sha1(f"greeting|{voice_key}|{SAMPLE_RATE}|{text}".encode()).hexdigest()[:16]
        return self.dir / f"greet-{digest}.pcm"

    def remember(self, to: str, variants: list[str]) -> None:
        clean = [v.strip() for v in variants if v and v.strip()]
        if to and clean:
            self.variants[to] = clean

    def pick(self, voice_key: str, to: str) -> tuple[str, bytes] | None:
        """A rendered wording for this number, or None."""
        ready = [(t, self.audio[(voice_key, t)]) for t in self.variants.get(to, []) if (voice_key, t) in self.audio]
        return random.choice(ready) if ready else None

    async def render(self, voice_key: str, renderer: Renderer | None, texts: list[str]) -> None:
        """Load or render each wording (one at a time: paid voices cap concurrency)."""
        async with self._lock:
            self.dir.mkdir(parents=True, exist_ok=True)
            for text in texts:
                key = (voice_key, text)
                if key in self.audio:
                    continue
                path = self._path(voice_key, text)
                if path.exists() and path.stat().st_size > 0:
                    self.audio[key] = path.read_bytes()
                    continue
                if renderer is None:
                    continue
                try:
                    from .acks import trim_silence

                    pcm = trim_silence(await renderer(text))
                except Exception as e:  # noqa: BLE001 - the live voice is the fallback
                    logger.warning(f"greeting render failed: {type(e).__name__}")
                    continue
                if pcm:
                    self.audio[key] = pcm
                    path.write_bytes(pcm)

    async def warm(self, fetch: Callable[[], Awaitable[list[dict]]], voice_key: str, renderer: Renderer | None) -> int:
        """Every allow-listed shop's wordings from the server, rendered in this voice."""
        try:
            shops = await fetch()
        except Exception as e:  # noqa: BLE001 - a call still renders its own on demand
            logger.warning(f"greeting warm-up skipped: {type(e).__name__}")
            return 0
        for shop in shops:
            self.remember(str(shop.get("to") or ""), [str(v) for v in shop.get("variants") or []])
        for to, texts in list(self.variants.items()):
            await self.render(voice_key, renderer, texts)
        ready = sum(1 for (vk, _t) in self.audio if vk == voice_key)
        logger.info(f"greetings ready: {ready} renders for {len(self.variants)} numbers")
        return ready


def media_messages(pcm: bytes) -> list[str]:
    """Telnyx media frames (PCMU, 20 ms each) for 8 kHz PCM."""
    out = []
    for i in range(0, len(pcm), FRAME_BYTES):
        chunk = pcm[i : i + FRAME_BYTES]
        if len(chunk) < FRAME_BYTES:
            chunk = chunk + b"\x00" * (FRAME_BYTES - len(chunk))
        out.append(json.dumps({"event": "media", "media": {"payload": base64.b64encode(g711.pcm_to_ulaw(chunk)).decode()}}))
    return out


class EarlyGreeting:
    """One greeting played straight to Telnyx before the pipeline is up."""

    def __init__(self, send_text: Callable[[str], Awaitable[None]], stream_started: float):
        self._send = send_text
        self.stream_started = stream_started
        self.text: str | None = None
        self.source = ""
        self.started_mono = 0.0
        self.duration_s = 0.0
        self.level_db = -90.0
        self.cut = False
        self.first_audio_ms: int | None = None
        self.on_started: Callable[["EarlyGreeting"], None] | None = None
        self.on_stopped: Callable[["EarlyGreeting"], None] | None = None

    @property
    def playing(self) -> bool:
        return bool(self.started_mono) and not self.cut and time.monotonic() < self.started_mono + self.duration_s

    async def play(self, text: str, pcm: bytes, source: str) -> None:
        if self.started_mono or self.cut:
            return
        self.text, self.source = text, source
        self.started_mono = time.monotonic()
        self.duration_s = len(pcm) / (2 * SAMPLE_RATE)
        self.level_db = level_dbfs(pcm)
        self.first_audio_ms = int((self.started_mono - self.stream_started) * 1000)
        logger.info(f"greeting: first audio written {self.first_audio_ms} ms after the stream started ({source})")
        if self.on_started is not None:
            self.on_started(self)
        # Telnyx queues media in order and plays it at its own pace: the whole line goes now.
        for message in media_messages(pcm):
            if self.cut:
                return
            await self._send(message)

    async def stop(self, why: str) -> None:
        """The caller talked over it: stop it at Telnyx (queued media dropped), never restart."""
        if self.cut or not self.started_mono:
            return
        self.cut = True
        await self._send(json.dumps({"event": "clear"}))
        logger.info(f"greeting stopped: {why}")
        if self.on_stopped is not None:
            self.on_stopped(self)


class PumpedWebSocket:
    """The call's websocket with one reader from stream start: Pipecat's transport reads
    the queue; until the pipeline listens, a caller talking over the early greeting cuts it."""

    def __init__(self, websocket, greeting: EarlyGreeting | None = None, encoding: str = "PCMU"):
        self._ws = websocket
        self._queue: asyncio.Queue = asyncio.Queue()
        self.greeting = greeting
        self.pipeline_listening = False
        self._loud_s = 0.0
        self._encoding = encoding
        self._task: asyncio.Task | None = None
        # Voice v7: the stream's own round trip, timed here (not behind the pipeline's start).
        self.rtt_sent_mono = 0.0
        self.rtt_ms: int | None = None

    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.create_task(self._pump())

    async def _pump(self) -> None:
        try:
            while True:
                message = await self._ws.receive()
                await self._queue.put(message)
                if message.get("type") == "websocket.disconnect":
                    return
                text = message.get("text")
                if text and self.rtt_sent_mono and self.rtt_ms is None and '"mark"' in text:
                    self._rtt_echo(text)
                if text and not self.pipeline_listening and self.greeting is not None and self.greeting.playing:
                    await self._watch(text)
        except Exception as e:  # noqa: BLE001 - the transport sees the disconnect
            await self._queue.put({"type": "websocket.disconnect", "code": 1006, "reason": type(e).__name__})

    async def send_rtt_mark(self) -> None:
        """A mark with nothing queued at Telnyx: its echo is the stream's round trip.
        Sent before the greeting's media, timed by this reader at once (voice v7: the old
        mark rode behind the pipeline's start-up and measured that, 819-1285 ms)."""
        self.rtt_sent_mono = time.monotonic()
        await self._ws.send_text(json.dumps({"event": "mark", "mark": {"name": "rtt"}}))

    def _rtt_echo(self, text: str) -> None:
        try:
            msg = json.loads(text)
        except ValueError:
            return
        if msg.get("event") == "mark" and (msg.get("mark") or {}).get("name") == "rtt":
            self.rtt_ms = int(round((time.monotonic() - self.rtt_sent_mono) * 1000))
            logger.info(f"stream_rtt_ms={self.rtt_ms} (mark round trip to Telnyx at stream start, nothing queued)")

    async def _watch(self, text: str) -> None:
        try:
            msg = json.loads(text)
        except ValueError:
            return
        if msg.get("event") != "media":
            return
        try:
            raw = base64.b64decode((msg.get("media") or {}).get("payload") or "")
        except ValueError:
            return
        pcm = g711.ulaw_to_pcm(raw) if self._encoding == "PCMU" else g711.alaw_to_pcm(raw)
        frame_s = len(pcm) / (2 * SAMPLE_RATE)
        # Louder than the greeting's own echo could be, and sustained.
        threshold = max(BARGE_DBFS, (self.greeting.level_db if self.greeting else -90.0) - 12.0)
        self._loud_s = self._loud_s + frame_s if level_dbfs(pcm) > threshold else max(0.0, self._loud_s - frame_s)
        if self._loud_s >= BARGE_S and self.greeting is not None:
            await self.greeting.stop("caller talked over it")

    async def receive(self) -> dict:
        return await self._queue.get()

    async def send_text(self, data: str) -> None:
        await self._ws.send_text(data)

    async def send_bytes(self, data: bytes) -> None:
        await self._ws.send_bytes(data)

    async def close(self, *args, **kwargs):
        return await self._ws.close(*args, **kwargs)

    def stop(self) -> None:
        if self._task is not None and not self._task.done():
            self._task.cancel()

    def __getattr__(self, name):
        return getattr(self._ws, name)
