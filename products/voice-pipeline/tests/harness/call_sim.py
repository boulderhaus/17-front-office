"""Plays Telnyx to the voice service: connected, start, then PCMU media in real
time from the caller WAVs, and records what the bot sends back.

    python -m tests.harness.call_sim --url ws://127.0.0.1:8799/ws \
        --scenario routine --audio AUDIO_DIR --out OUT_DIR

The bot's audio is laid out the way a phone would play it (each frame after the
previous one, cut at a `clear`), so the WAVs and timings are what a caller hears.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import time
import uuid
import wave
from dataclasses import dataclass, field
from pathlib import Path

import websockets
from pipecat.audio import g711

import array
import math
import random

import re

from .scenarios import ANSWERS, CUT_LINES, FAKE_SETUP, FALLBACK_ANSWER, OPTIONS, SCENARIOS

RATE = 8000
FRAME_MS = 20
FRAME_SAMPLES = RATE * FRAME_MS // 1000
SILENCE_PCM = b"\x00\x00" * FRAME_SAMPLES
QUIET_AFTER_BOT_S = 2.0
END_WAIT_S = 20.0  # after the script, how long the caller stays on for Otto to close


def cough_clip(seed: int = 7) -> bytes:
    """A synthetic cough: a 0.35 s burst of low-passed noise, fast attack, quick decay."""
    rng = random.Random(seed)
    n = int(0.35 * RATE)
    out = array.array("h", [0] * n)
    prev = 0.0
    for i in range(n):
        prev = 0.6 * prev + 0.4 * rng.uniform(-1, 1)
        t = i / RATE
        env = min(1.0, t / 0.02) * math.exp(-t / 0.09)
        out[i] = int(max(-32768, min(32767, prev * env * 32767 * 0.5)))
    return out.tobytes()


def noise_frame(level_db: float, state: list[float], rng: random.Random) -> bytes:
    amp = 32767 * (10 ** (level_db / 20)) * 3.0
    out = array.array("h", [0] * FRAME_SAMPLES)
    prev = state[0]
    for i in range(FRAME_SAMPLES):
        prev = 0.97 * prev + 0.03 * rng.uniform(-1, 1)
        out[i] = int(max(-32768, min(32767, prev * amp)))
    state[0] = prev
    return out.tobytes()


def mix(a: bytes, b: bytes) -> bytes:
    x = array.array("h", a)
    y = array.array("h", b[: len(a)].ljust(len(a), b"\x00"))
    return array.array("h", [max(-32768, min(32767, x[i] + y[i])) for i in range(len(x))]).tobytes()


def read_wav(path: Path) -> bytes:
    with wave.open(str(path), "rb") as w:
        assert w.getframerate() == RATE and w.getnchannels() == 1
        return w.readframes(w.getnframes())


def write_wav(path: Path, pcm: bytes, channels: int = 1) -> None:
    with wave.open(str(path), "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(pcm)


@dataclass
class Sim:
    t0: float = field(default_factory=time.monotonic)
    # Caller side
    speaking: bytes = b""
    caller_segments: list[tuple[float, bytes]] = field(default_factory=list)
    line_marks: list[dict] = field(default_factory=list)
    # Bot side, as played
    bot_segments: list[list] = field(default_factory=list)  # [play_start, pcm]
    cursor: float = 0.0
    clears: list[float] = field(default_factory=list)
    turn_bot_start: float | None = None
    last_line_end: float = 0.0
    closed_by_server: bool = False
    raw_media_frames: int = 0
    clears_while_playing: list[float] = field(default_factory=list)
    options: dict = field(default_factory=dict)
    wall_t0: float = field(default_factory=time.time)

    def bot_audio_at(self, t: float, n_bytes: int) -> bytes:
        """What the phone is playing at time t (for the echo path)."""
        out = bytearray(n_bytes)
        for start, pcm in self.bot_segments:
            end = start + len(pcm) / (2 * RATE)
            if end <= t or start >= t + n_bytes / (2 * RATE):
                continue
            off = int((t - start) * RATE) * 2
            for j in range(0, n_bytes, 2):
                k = off + j
                if 0 <= k < len(pcm) - 1:
                    out[j : j + 2] = pcm[k : k + 2]
        return bytes(out)

    def now(self) -> float:
        return time.monotonic() - self.t0

    def bot_playing(self) -> bool:
        return self.cursor > self.now()

    def on_media(self, pcm: bytes) -> None:
        now = self.now()
        start = max(self.cursor, now)
        self.bot_segments.append([start, pcm])
        self.cursor = start + len(pcm) / (2 * RATE)
        if self.turn_bot_start is None and start >= self.last_line_end:
            self.turn_bot_start = start
        self.raw_media_frames += 1

    def on_clear(self) -> None:
        now = self.now()
        self.clears.append(now)
        if self.bot_playing():
            self.clears_while_playing.append(now)
        kept = []
        for start, pcm in self.bot_segments:
            if start >= now:
                continue
            end = start + len(pcm) / (2 * RATE)
            if end > now:
                pcm = pcm[: int((now - start) * RATE) * 2]
            kept.append([start, pcm])
        self.bot_segments = kept
        self.cursor = now


async def sender(ws, sim: Sim, stream_id: str, stop: asyncio.Event) -> None:
    seq = 2
    chunk = 0
    next_t = time.monotonic()
    rng = random.Random(3)
    noise_state = [0.0]
    noise_db = sim.options.get("noise_db")
    echo_db = sim.options.get("echo_db")
    echo_gain = 10 ** (echo_db / 20) if echo_db is not None else 0.0
    echo_delay = sim.options.get("echo_delay_ms", 80) / 1000
    while not stop.is_set():
        if sim.speaking:
            pcm, sim.speaking = sim.speaking[: FRAME_SAMPLES * 2], sim.speaking[FRAME_SAMPLES * 2 :]
            pcm = pcm.ljust(FRAME_SAMPLES * 2, b"\x00")
        else:
            pcm = SILENCE_PCM
        if noise_db is not None:
            pcm = mix(pcm, noise_frame(noise_db, noise_state, rng))
        if echo_gain:
            back = array.array("h", sim.bot_audio_at(sim.now() - echo_delay, FRAME_SAMPLES * 2))
            pcm = mix(pcm, array.array("h", [int(v * echo_gain) for v in back]).tobytes())
        payload = base64.b64encode(g711.pcm_to_ulaw(pcm)).decode()
        msg = {
            "event": "media",
            "sequence_number": str(seq),
            "media": {"track": "inbound", "chunk": str(chunk), "timestamp": str(chunk * FRAME_MS), "payload": payload},
            "stream_id": stream_id,
        }
        try:
            await ws.send(json.dumps(msg))
        except websockets.ConnectionClosed:
            return
        seq += 1
        chunk += 1
        next_t += FRAME_MS / 1000
        await asyncio.sleep(max(0, next_t - time.monotonic()))


async def receiver(ws, sim: Sim, stop: asyncio.Event) -> None:
    try:
        async for raw in ws:
            msg = json.loads(raw)
            ev = msg.get("event")
            if ev == "media":
                sim.on_media(g711.ulaw_to_pcm(base64.b64decode(msg["media"]["payload"])))
            elif ev == "clear":
                sim.on_clear()
    except websockets.ConnectionClosed:
        pass
    sim.closed_by_server = True
    stop.set()


async def say(sim: Sim, key: str, pcm: bytes, mode) -> None:
    start = sim.now()
    sim.speaking = pcm
    sim.caller_segments.append((start, pcm))
    dur = len(pcm) / (2 * RATE)
    await asyncio.sleep(dur)
    end = sim.now()
    sim.line_marks.append({"line": key, "mode": mode if isinstance(mode, str) else f"into_bot {mode[1]}s", "start": start, "end": end})
    sim.last_line_end = end
    sim.turn_bot_start = None


async def wait_bot_done(sim: Sim, stop: asyncio.Event, quiet: float = QUIET_AFTER_BOT_S, timeout: float = 25) -> None:
    deadline = sim.now() + timeout
    while sim.now() < deadline and not stop.is_set():
        if sim.turn_bot_start is not None and not sim.bot_playing() and sim.now() - sim.cursor >= quiet:
            return
        await asyncio.sleep(0.02)


async def wait_into_bot(sim: Sim, stop: asyncio.Event, seconds: float, timeout: float = 25) -> None:
    deadline = sim.now() + timeout
    while sim.now() < deadline and not stop.is_set():
        if sim.turn_bot_start is not None and sim.bot_playing() and sim.now() - sim.turn_bot_start >= seconds:
            return
        await asyncio.sleep(0.01)


async def last_otto_line(http_base: str, call_id: str) -> str:
    """What Otto said last on this call, from the fake server's utterance log."""
    import httpx

    async with httpx.AsyncClient(timeout=5) as client:
        reqs = (await client.get(f"{http_base}/debug/fake-otto")).json()["requests"]
    turns = [r["body"] for r in reqs if r["path"] == "/pipeline/calls/utterance" and r["body"].get("call_id") == call_id]
    # E0 (routing audit): what Otto said since the caller last spoke, and of that its last question. The last
    # post alone was often a say line posted after the question, so the clip answered the wrong thing.
    since = []
    for body in turns:
        if body.get("role") == "user":
            since = []
        elif body.get("role") == "assistant":
            since.append(body.get("text", ""))
    asked = [line for line in since if "?" in line]
    return asked[-1] if asked else (since[-1] if since else "")


def pick_answer(scenario: str, otto_said: str) -> str:
    # Answer what Otto asked last: its last question, else the whole line.
    questions = re.findall(r"[^.!?]*\?", otto_said)
    if not questions:
        # E0: no question since the caller spoke: an "okay", never a clip routed on a statement's words
        # (that replayed "this number's good" after "the owner will call you back at this number").
        return FALLBACK_ANSWER
    otto_said = questions[-1]
    for pattern, key in ANSWERS.get(scenario, []):
        if re.search(pattern, otto_said, re.I):
            return key
    return FALLBACK_ANSWER


async def run(url: str, scenario: str, audio_dir: Path, out_dir: Path, otto: str | None = None, caller: str = "+12175550130") -> dict:
    """otto: the server's debug base when it isn't the voice service's own fake (the pre-deploy gate's real
    server, whose calendar is set per server, so no reset is sent). caller: the made-up caller's number."""
    steps = SCENARIOS[scenario]
    keys = {key for key, _ in steps if not key.startswith("@")} | {k for _, k in ANSWERS.get(scenario, [])} | ({FALLBACK_ANSWER} if scenario in ANSWERS else set())
    clips = {key: (cough_clip() if key == "cough" else read_wav(audio_dir / f"{key}.wav")) for key in keys}
    http_base = url.replace("ws://", "http://").rsplit("/ws", 1)[0]
    otto_base = (otto or http_base).rstrip("/")
    if scenario in ANSWERS and not otto:
        import httpx

        async with httpx.AsyncClient(timeout=5) as client:
            await client.post(f"{http_base}/debug/fake-otto/reset", json=FAKE_SETUP.get(scenario, {}))
    sim = Sim(options=OPTIONS.get(scenario, {}))
    stream_id = str(uuid.uuid4())
    call_id = f"v3:harness-{uuid.uuid4().hex[:12]}"
    stop = asyncio.Event()
    async with websockets.connect(url, max_size=None) as ws:
        await ws.send(json.dumps({"event": "connected", "version": "1.0.0"}))
        await ws.send(
            json.dumps(
                {
                    "event": "start",
                    "sequence_number": "1",
                    "start": {
                        "call_control_id": call_id,
                        "client_state": None,
                        "from": caller,
                        "to": "+15550100222",
                        "media_format": {"encoding": "PCMU", "sample_rate": 8000, "channels": 1},
                    },
                    "stream_id": stream_id,
                }
            )
        )
        sim.t0 = time.monotonic()
        sim.wall_t0 = time.time()
        tasks = [asyncio.create_task(sender(ws, sim, stream_id, stop)), asyncio.create_task(receiver(ws, sim, stop))]
        for key, mode in steps:
            if stop.is_set():
                break
            if mode == "after_bot":
                await wait_bot_done(sim, stop)
            elif mode == "now":
                pass
            else:
                await wait_into_bot(sim, stop, mode[1])
            if key.startswith("@pause:"):
                # The caller says nothing for that long (thinking, or looking something up).
                seconds = float(key.split(":", 1)[1])
                sim.line_marks.append({"line": key, "mode": "action", "start": sim.now(), "end": sim.now() + seconds})
                await asyncio.sleep(seconds)
                continue
            if key == "@answer":
                await asyncio.sleep(0.6)  # the agent line's utterance post lands
                otto_said = await last_otto_line(otto_base, call_id)
                key = pick_answer(scenario, otto_said)
                sim.line_marks.append({"line": "@heard", "mode": "action", "start": sim.now(), "end": sim.now(), "otto": otto_said})
            if key.startswith("@voice:"):
                import httpx

                async with httpx.AsyncClient(timeout=10) as client:
                    await client.post(f"{http_base}/debug/voice", params={"mode": key.split(":", 1)[1]})
                sim.line_marks.append({"line": key, "mode": "action", "start": sim.now(), "end": sim.now()})
                continue
            await say(sim, key, clips[key], mode)
        if not stop.is_set() and scenario in ANSWERS:
            # E0: out of script: the caller closes ("Nope, that's it.") so the call ends on Otto's goodbye.
            await wait_bot_done(sim, stop)
            if not stop.is_set():
                await say(sim, "thatsit", clips.get("thatsit") or read_wav(audio_dir / "thatsit.wav"), "after_bot")
        await wait_bot_done(sim, stop, quiet=2.5)
        # E0: the call should end on Otto's close, not on the harness hanging up: wait for the server to end it.
        deadline = sim.now() + END_WAIT_S
        while not stop.is_set() and sim.now() < deadline:
            await asyncio.sleep(0.1)
        if not stop.is_set():
            try:
                await ws.send(json.dumps({"event": "stop", "stream_id": stream_id}))
            except websockets.ConnectionClosed:
                pass
            await asyncio.sleep(0.5)
        stop.set()
        for t in tasks:
            t.cancel()
    return report(sim, scenario, call_id, out_dir)


def report(sim: Sim, scenario: str, call_id: str, out_dir: Path) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    total = max([sim.cursor] + [s + len(p) / (2 * RATE) for s, p in sim.caller_segments]) + 0.5
    n = int(total * RATE)
    bot = bytearray(n * 2)
    caller = bytearray(n * 2)
    for start, pcm in sim.bot_segments:
        i = int(start * RATE) * 2
        bot[i : i + len(pcm)] = pcm[: max(0, len(bot) - i)]
    for start, pcm in sim.caller_segments:
        i = int(start * RATE) * 2
        caller[i : i + len(pcm)] = pcm[: max(0, len(caller) - i)]
    stereo = bytearray()
    for i in range(0, n * 2, 2):
        stereo += caller[i : i + 2] + bot[i : i + 2]
    write_wav(out_dir / "bot.wav", bytes(bot))
    write_wav(out_dir / "caller.wav", bytes(caller))
    write_wav(out_dir / "call_stereo_caller_left_bot_right.wav", bytes(stereo), channels=2)

    starts = sorted(s for s, _ in sim.bot_segments)
    lines = []
    for mark in sim.line_marks:
        entry = dict(mark)
        after = [s for s in starts if s >= mark["end"]]
        entry["caller_end_to_first_bot_audio_ms"] = int((after[0] - mark["end"]) * 1000) if after else None
        if mark["mode"].startswith("into_bot"):
            clears = [c for c in sim.clears if mark["start"] <= c <= mark["end"] + 3]
            entry["clear_after_speech_start_ms"] = int((clears[0] - mark["start"]) * 1000) if clears else None
            heard = [s + len(p) / (2 * RATE) for s, p in sim.bot_segments if s < mark["start"] + 3 and s + len(p) / (2 * RATE) > mark["start"]]
            entry["bot_heard_after_speech_start_ms"] = int((max(heard) - mark["start"]) * 1000) if heard else 0
        entry["start"] = round(entry["start"], 3)
        entry["end"] = round(entry["end"], 3)
        lines.append(entry)
    # A cut-off: Otto starts talking while the caller is still mid-line (a line said after Otto finished).
    seg_starts = sorted(s0 for s0, _ in sim.bot_segments)
    cut_offs = [
        m["line"] for m in sim.line_marks
        if m["mode"] == "after_bot" and any(m["start"] + 0.1 < s0 < m["end"] - 0.05 for s0 in seg_starts)
    ]
    gaps = [l["caller_end_to_first_bot_audio_ms"] for l in lines if l["mode"] == "after_bot" and l["caller_end_to_first_bot_audio_ms"] is not None]
    cut_starts = [m["start"] for m in sim.line_marks if m["line"] in CUT_LINES]
    false_cuts = [round(c, 3) for c in sim.clears_while_playing if not any(0 <= c - s0 <= 3 for s0 in cut_starts)]
    result = {
        "scenario": scenario,
        "wall_t0": sim.wall_t0,
        "options": sim.options,
        "false_cuts": false_cuts,
        "call_id": call_id,
        "duration_s": round(total, 2),
        "first_bot_audio_s": round(starts[0], 3) if starts else None,
        "clears": [round(c, 3) for c in sim.clears],
        "bot_media_frames": sim.raw_media_frames,
        "closed_by_server": sim.closed_by_server,
        "lines": lines,
        "cut_offs": cut_offs,
        "audible_gaps_ms": gaps,
    }
    (out_dir / "result.json").write_text(json.dumps(result, indent=2))
    return result


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--url", default="ws://127.0.0.1:8799/ws")
    p.add_argument("--scenario", required=True, choices=sorted(SCENARIOS))
    p.add_argument("--audio", required=True, type=Path)
    p.add_argument("--out", required=True, type=Path)
    p.add_argument("--otto", default=None, help="the server's debug base, when not the voice service's own fake")
    p.add_argument("--caller", default="+12175550130")
    a = p.parse_args()
    print(json.dumps(asyncio.run(run(a.url, a.scenario, a.audio, a.out, a.otto, a.caller)), indent=2))


if __name__ == "__main__":
    main()
