"""Instant acknowledgements: short clips in the call's own voice, cached at 8 kHz.

Played 150-400 ms after the caller stops when the real reply isn't ready yet,
and "one sec" the moment a tool call starts. Rendered once per voice (startup or
first use) and kept on disk, so a call never waits on them.
"""

from __future__ import annotations

import array
import asyncio
import hashlib
import random
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path

from loguru import logger

SAMPLE_RATE = 8000

# At least 20 variants (contract A4), none repeated within a call.
ACK_LINES = [
    "Mm-hm.", "Okay.", "Yeah.", "Got it.", "Okay, yeah.", "Right.", "Sure.", "Oh, okay.",
    "Alright.", "Mhm, okay.", "Gotcha.", "Okay, got it.", "Yep.", "Ah, okay.", "Right, okay.",
    "Yeah, okay.", "Uh-huh.", "Okay, sure.", "Alright, yeah.", "Oh, got it.", "Mm, okay.", "Yeah, got it.",
]
# Voice v3: stall clips by class, worded differently (not takes of one line), drawn
# without repeats per call, never added to the model's context. Only for a wait the
# caller can hear (a lookup), never before a save. A lookup still running at about
# 2.5 s gets a second, different one from "thinking".
HOLD_CLASSES = {
    # Short lookups: the area check, an approved answer.
    "hold_short": ["One sec.", "Let me check.", "Hang on, let me look.", "Okay, checking.", "Just a sec.", "Lemme see."],
    # The calendar and booking.
    "hold_long": [
        "Let me pull up the calendar.",
        "Okay, let me look at the schedule.",
        "Give me a second with the calendar.",
        "Let me see what's open.",
        "Checking the schedule now.",
        "Okay, pulling that up.",
    ],
    # Voice v6: the model's words not out 0.9 s after the opener ended: once, never dead air.
    "still": ["Just a sec.", "One moment.", "Bear with me.", "Mm, one sec.", "Let me see here.", "Okay, one sec."],
    # A lookup that is taking a while.
    "thinking": ["Hmm, it's being slow.", "Bear with me a sec.", "Almost got it.", "Still loading, one moment.", "Still looking.", "Okay, nearly there."],
}
HOLD_LINES = [line for lines in HOLD_CLASSES.values() for line in lines]
# Voice v5: openers. A tiny reaction a front-desk person makes while starting to
# answer, by what the caller just did; played the instant the reply is released
# when the model's words aren't ready, and the model continues from it. A
# described problem gets neutral, sympathetic ones, never cheerful.
OPENER_CLASSES = {
    # Comma-free and short: a voice pauses at a comma (Aura rendered "Oh, okay." at 1.3 s).
    # "Oh"-type reactions only for a described problem (voice v6: "Oh." after a name
    # became "Oh, Sam."); everything else gets a plain acknowledgement.
    "problem": ["Oh okay.", "Oh.", "Mm.", "Hmm.", "Ah okay.", "Mm yeah."],
    "name": ["Got it.", "Okay.", "Perfect.", "Thanks.", "Thank you.", "Great."],
    "ack": ["Okay.", "Got it.", "Alright.", "Sure.", "Mm-hm.", "Okay got it."],
    "yes_no": ["Okay.", "Alright.", "Sure.", "Got it.", "Good.", "Mm-hm."],
    "address": ["Got it.", "Okay.", "Alright.", "Mm-hm.", "Gotcha.", "Okay got it."],
    "question": ["Sure.", "Yeah.", "Hmm.", "Let's see.", "Good question.", "Sure thing."],
    "time": ["Okay.", "Alright.", "Sure.", "Got it.", "Mm-hm.", "Okay sure."],
}
OPENER_LINES = list(dict.fromkeys(line for lines in OPENER_CLASSES.values() for line in lines))
# Longer than this and it stops being a reaction (rendered lengths vary by voice).
OPENER_MAX_MS = 550
# Rendered in the same voice to measure its loudness, so clips match the live voice.
REFERENCE_LINE = "Okay, I can get someone out to take a look at that for you."

Renderer = Callable[[str], Awaitable[bytes]]
RENDER_ATTEMPTS = 4
RENDER_BACKOFF_S = 0.75


def trim_silence(pcm: bytes, threshold: int = 300, pad_ms: int = 20, sample_rate: int = SAMPLE_RATE) -> bytes:
    """Cut leading and trailing quiet so the clip starts the instant it's played."""
    samples = array.array("h", pcm[: len(pcm) - len(pcm) % 2])
    if not samples:
        return b""
    loud = [i for i, s in enumerate(samples) if abs(s) > threshold]
    if not loud:
        return b""
    pad = sample_rate * pad_ms // 1000
    start, end = max(0, loud[0] - pad), min(len(samples), loud[-1] + pad)
    clip = samples[start:end]
    # 10 ms fade in and out: no click at the edges.
    fade = min(len(clip) // 2, sample_rate // 100)
    for i in range(fade):
        gain = i / fade
        clip[i] = int(clip[i] * gain)
        clip[-1 - i] = int(clip[-1 - i] * gain)
    return clip.tobytes()


def tighten(pcm: bytes, max_gap_ms: int = 50, threshold: int = 300, sample_rate: int = SAMPLE_RATE) -> bytes:
    """Inner pauses cut to max_gap_ms (10 ms blocks under `threshold`): voices pause
    long at a comma ("Oh, okay." rendered at 1.3 s on Aura), and an opener is a
    reaction, not a sentence (voice v5)."""
    block = sample_rate // 100 * 2
    keep = max(0, max_gap_ms // 10)
    out = bytearray()
    quiet: list[bytes] = []
    for i in range(0, len(pcm), block):
        chunk = pcm[i : i + block]
        samples = array.array("h", chunk[: len(chunk) - len(chunk) % 2])
        if samples and max(abs(x) for x in samples) < threshold:
            quiet.append(chunk)
            continue
        out += b"".join(quiet[:keep])
        quiet.clear()
        out += chunk
    return bytes(out)


def rms(pcm: bytes) -> float:
    samples = array.array("h", pcm[: len(pcm) - len(pcm) % 2])
    if not samples:
        return 0.0
    return (sum(s * s for s in samples) / len(samples)) ** 0.5


def match_loudness(pcm: bytes, target_rms: float, max_gain: float = 4.0) -> bytes:
    """Scale a clip to the live voice's RMS, so an ack is never louder or quieter than the reply."""
    current = rms(pcm)
    if current <= 0 or target_rms <= 0:
        return pcm
    gain = min(max_gain, target_rms / current)
    samples = array.array("h", pcm[: len(pcm) - len(pcm) % 2])
    for i, s in enumerate(samples):
        samples[i] = max(-32768, min(32767, int(s * gain)))
    return samples.tobytes()


def duration_ms(pcm: bytes, sample_rate: int = SAMPLE_RATE) -> int:
    return len(pcm) * 1000 // (2 * sample_rate)


@dataclass
class AckLibrary:
    voice_key: str  # provider + voice: one cache per voice
    renderer: Renderer | None
    cache_dir: Path
    clips: dict[str, bytes] = field(default_factory=dict)
    _last: dict[str, str] = field(default_factory=dict)
    _lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    _ready: bool = False
    _reference: bytes | None = None
    _render_slots: asyncio.Semaphore = field(default_factory=lambda: asyncio.Semaphore(1))

    def _path(self, text: str) -> Path:
        digest = hashlib.sha1(f"{self.voice_key}|{SAMPLE_RATE}|{text}".encode()).hexdigest()[:16]
        return self.cache_dir / f"{digest}.pcm"

    async def ensure(self, kinds: tuple[str, ...] = ("ack", "hold")) -> None:
        """Render (or load) the clips of `kinds`: 'hold' alone for ACK_MODE=tools_only,
        so a paid voice isn't spent on acknowledgements that will never play."""
        wanted = [REFERENCE_LINE] + (ACK_LINES if "ack" in kinds else []) + (HOLD_LINES if "hold" in kinds else [])
        wanted += [line for line in OPENER_LINES if "opener" in kinds and line not in wanted]
        wanted += [line for k in kinds if k in HOLD_CLASSES for line in HOLD_CLASSES[k] if line not in wanted]
        if self._ready and all(t in self.clips for t in wanted if t != REFERENCE_LINE):
            return
        async with self._lock:
            self.cache_dir.mkdir(parents=True, exist_ok=True)
            missing = []
            for text in wanted:
                if text in self.clips:
                    continue
                path = self._path(text)
                if path.exists() and path.stat().st_size > 0:
                    self.clips[text] = path.read_bytes()
                else:
                    missing.append(text)
            if missing and self.renderer is not None:
                # Sequential (gather over a one-slot semaphore), each with retries.
                results = await asyncio.gather(*(self._render(t) for t in missing), return_exceptions=True)
                for text, pcm in zip(missing, results):
                    if isinstance(pcm, BaseException) or not pcm:
                        status = getattr(getattr(pcm, "response", None), "status_code", None)
                        why = f"{type(pcm).__name__} {status or ''}".strip() if isinstance(pcm, BaseException) else "empty"
                        logger.warning(f"ack clip render failed ({why})")
                        continue
                    self.clips[text] = pcm
                    self._path(text).write_bytes(pcm)
            for text in OPENER_LINES:
                if text in self.clips:
                    self.clips[text] = tighten(self.clips[text])
            ref = self.clips.pop(REFERENCE_LINE, None)
            if ref:
                target = rms(ref)
                self.clips = {t: match_loudness(p, target) for t, p in self.clips.items()}
                self._reference = ref
            have = sum(1 for t in wanted if t in self.clips)
            logger.info(f"ack clips ready: {have} of {len(wanted) - 1} wanted ({','.join(kinds)})")
            self._ready = True

    async def _render(self, text: str) -> bytes:
        assert self.renderer is not None
        # One at a time: paid voices cap concurrent requests (Cartesia answered 429
        # "Too many concurrent requests" next to the live call's own socket). A
        # 429, a 5xx or a dropped connection is retried with a growing pause.
        async with self._render_slots:
            for attempt in range(RENDER_ATTEMPTS):
                try:
                    return trim_silence(await self.renderer(text))
                except Exception as e:
                    status = getattr(getattr(e, "response", None), "status_code", None)
                    retryable = status is None or status == 429 or status >= 500
                    if attempt < RENDER_ATTEMPTS - 1 and retryable:
                        await asyncio.sleep(RENDER_BACKOFF_S * (attempt + 1))
                        continue
                    raise
            return b""

    def opener(self, cls: str, used: set[str]) -> tuple[str, bytes] | None:
        """An opener of class `cls` not used on this call (and short enough), or None.
        Not marked used here: only one that plays is."""
        lines = [t for t in OPENER_CLASSES.get(cls, []) if t in self.clips and t not in used]
        lines = [t for t in lines if duration_ms(self.clips[t]) <= OPENER_MAX_MS]
        if not lines:
            return None
        text = random.choice(lines)
        return text, self.clips[text]

    def pick(self, kind: str, used: set[str] | None = None) -> tuple[str, bytes] | None:
        """A clip of `kind` ('ack' or 'hold'): none from `used` (this call's), never
        the same one twice running. When a call has used them all, hold lines may
        repeat (not back to back); ack clips stop."""
        lines = ACK_LINES if kind == "ack" else HOLD_CLASSES.get(kind, HOLD_LINES)
        available = [t for t in lines if t in self.clips]
        if used is not None:
            fresh = [t for t in available if t not in used]
            if not fresh and kind == "ack":
                return None
            available = fresh or available
        if not available:
            return None
        choices = [t for t in available if t != self._last.get(kind)] or available
        text = random.choice(choices)
        self._last[kind] = text
        if used is not None:
            used.add(text)
        return text, self.clips[text]


def clip_kinds(ack_mode: str, openers: bool = False) -> tuple[str, ...]:
    kinds = ("ack", "hold") if ack_mode == "on" else ("hold",) if ack_mode != "off" else ()
    return kinds + (("opener",) if openers else ())


_LIBRARIES: dict[str, AckLibrary] = {}


def library_for(voice_key: str, renderer: Renderer | None, cache_dir: str) -> AckLibrary:
    lib = _LIBRARIES.get(voice_key)
    if lib is None:
        lib = AckLibrary(voice_key=voice_key, renderer=renderer, cache_dir=Path(cache_dir))
        _LIBRARIES[voice_key] = lib
    return lib
