"""Pre-deploy gate: real calls, end to end, on the real stack, run locally.

Each scenario gets its own copy of the real Node server (in memory, scripts/gate-server.ts) and its own voice
service, pointed at the real model (Telnyx inference), real Deepgram Flux and real Cartesia. A synthetic caller
plays the scenario over the Telnyx media-stream protocol (tests/harness/call_sim.py). The gate then checks the
server's request log, the voice service's log and the stereo recording. Run it through tools/gate.sh.

Exit 0 when every check passes, 1 when any fails, 2 when it can't run (a key missing: no fallback, ever).
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import secrets
import socket
import statistics
import subprocess
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

HERE = Path(__file__).resolve().parent
VOICE = HERE.parent
SERVER = VOICE.parent / "ai-front-office"
sys.path.insert(0, str(VOICE))
sys.path.insert(0, str(HERE))

from bot.style import _CALLBACK, FactBook, is_disclosure, is_safety_line, question_goal  # noqa: E402
from measure_call import measure, pct  # noqa: E402

# BOT_MODE=s2s (bot/s2s.py): one speech-to-speech model (Gemini Live) instead of Flux + a text model + Cartesia.
S2S = os.getenv("BOT_MODE", "").strip().lower() == "s2s"
REQUIRED_KEYS = ("GEMINI_API_KEY",) if S2S else ("TELNYX_API_KEY", "DEEPGRAM_API_KEY", "CARTESIA_API_KEY")
# The review's checklist (call 10): caller end to first sound, and silence inside one of Otto's turns.
FIRST_MEDIAN_MS = float(os.getenv("GATE_FIRST_MEDIAN_MS", "500"))
FIRST_P95_MS = float(os.getenv("GATE_FIRST_P95_MS", "900"))
INNER_SILENCE_MS = float(os.getenv("GATE_INNER_SILENCE_MS", "400"))
GREETING_S = float(os.getenv("GATE_GREETING_S", "1.0"))  # stream start to the greeting's first sound
LONGEST_TURN_S = float(os.getenv("GATE_LONGEST_TURN_S", "12"))  # the recap cap (call 10, fix 5)
CALL_TIMEOUT_S = float(os.getenv("GATE_CALL_TIMEOUT_S", "300"))
WAVE = int(os.getenv("GATE_PARALLEL", "5"))

# scenario -> the shop calendar for its server.
SCENARIOS = {
    "drip": "two",          # 1. routine, one fact per turn
    "volunteer": "two",     # 2. name, town, problem and number early, out of order
    "gas": "two",           # 3. gas smell
    "interrupt2": "two",    # 4. two real interruptions
    "silence": "two",       # 5. six seconds of silence mid-call
    "notimes": "none",      # 6a. the calendar has nothing open
    "slowcal": "timeout",   # 6b. the calendar lookup times out
    "hi_over": "two",       # 7. "hi" over the greeting
    "realperson": "two",    # 8. "are you a real person?"
}

# What each caller line gives (read off the server's copy of what the caller said, in order).
GIVEN = {
    "name": re.compile(r"\b(sam|carter|jordan|ellis|john|smith|dana)\b", re.I),
    "address": re.compile(r"\bbirch\b.*\blakeview\b|\blakeview\b.*\bbirch\b", re.I),
    "callback": re.compile(r"\b(this number|this one|number'?s (?:the )?(?:best|good|fine))\b", re.I),
}
# "take care of that" is not a goodbye (the realperson run ended on it).
GOODBYE = re.compile(r"\b(?:good)?bye\b|\bhave a (?:good|great|nice)\b|\btake care\b(?!\s+of)|\btalk soon\b", re.I)
ERROR_LINE = re.compile(r"\|\s*ERROR\s*\||ErrorFrame|Traceback \(most recent call last\)")


@dataclass
class Check:
    name: str
    ok: bool
    detail: str = ""


@dataclass
class Outcome:
    scenario: str
    checks: list[Check] = field(default_factory=list)
    numbers: dict = field(default_factory=dict)

    def add(self, name: str, ok: bool, detail: str = "") -> None:
        self.checks.append(Check(name, ok, detail))


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def sentences(text: str) -> list[str]:
    return [s.strip() for s in re.findall(r"[^.!?]+[.!?]?", text or "") if s.strip()]


def norm(text: str) -> list[str]:
    return re.findall(r"[a-z0-9']+", (text or "").lower())


def _ts(iso: str | None) -> float:
    from datetime import datetime

    try:
        return datetime.fromisoformat(str(iso).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def tool_name(path: str) -> str:
    return path.rsplit("/", 1)[-1].replace("-", "_")


# ---------------------------------------------------------------- checks


def _example_ngrams(n: int = 5) -> set[tuple[str, ...]]:
    from bot.baseline import EXAMPLES

    grams: set[tuple[str, ...]] = set()
    for line in EXAMPLES.splitlines():
        if not line.startswith("Otto:") or "bye now" in line.lower():
            continue
        words = norm(line[len("Otto:"):])
        grams |= {tuple(words[i : i + n]) for i in range(len(words) - n + 1)}
    return grams


EXAMPLE_NGRAMS = _example_ngrams()


def example_copy(text: str, n: int = 5, exclude: set | None = None) -> bool:
    words = norm(text)
    grams = {tuple(words[i : i + n]) for i in range(len(words) - n + 1)}
    return bool((grams & EXAMPLE_NGRAMS) - (exclude or set()))


def check_transcript(out: Outcome, requests: list[dict], call_id: str, result: dict) -> None:
    log = [r for r in requests if (r.get("body") or {}).get("call_id") == call_id or r["path"].startswith("/tools/")]
    turns = [r for r in log if r["path"] == "/pipeline/calls/utterance"]
    said = [r for r in turns if r["body"].get("role") == "assistant"]
    heard = [r for r in turns if r["body"].get("role") == "user"]
    start = next((r.get("answer") or {} for r in log if r["path"] == "/pipeline/calls/start"), {})
    out.add("call_let_in", start.get("call_access") == "allowed" and bool(said), f"call_access={start.get('call_access')!r} otto_lines={len(said)}")
    greet = result.get("first_bot_audio_s")
    out.add("greeting_fast", greet is not None and greet <= GREETING_S, f"{greet} s (<= {GREETING_S})")
    out.numbers["otto_lines"] = len(said)
    out.numbers["caller_posts"] = len(heard)

    # The call reaches a proper goodbye: the server ended it, and Otto's last line says goodbye.
    last = said[-1]["body"].get("text", "") if said else ""
    out.add("goodbye", bool(result.get("closed_by_server")) and bool(GOODBYE.search(" ".join(sentences(last)[-2:]))), f"ended_by_server={result.get('closed_by_server')} last={last[-80:]!r}")

    # No question for a slot already filled; no claim without a lookup fact behind it.
    book = FactBook()
    filled: set[str] = set()
    reasks, claims, callbacks = [], [], []
    # s2s answers coverage from the shop's Area served list in the prompt: a caller naming a listed town backs it.
    served = re.findall(r"Area served: (.+?)(?: and nearby)?\.(?:\s|$)", str(start.get("prompt", ""))) if S2S else []
    area = [re.sub(r"\s+[A-Z]{2}$", "", t.strip()).lower() for t in (served[0].split(",") if served else []) if t.strip() and not t.strip().isdigit()]
    for r in log:
        body, answer = r.get("body") or {}, r.get("answer") or {}
        if r["path"].startswith("/tools/"):
            if isinstance(answer, dict):
                result = answer.get("result") if isinstance(answer.get("result"), dict) else answer
                book.add_tool(tool_name(r["path"]), result)
                if S2S and tool_name(r["path"]) == "check_availability":
                    # s2s says the prefetched times in spoken words ("today around 3 in the afternoon"): the same
                    # facts, rounded to the half hour by bot/s2s.py spoken_slot, from this answer's slots.
                    from datetime import datetime

                    from bot.s2s import spoken_slot

                    at = datetime.fromisoformat(str(r.get("at")).replace("Z", "+00:00"))
                    book.tool_text += " " + "; ".join(spoken_slot(str(x["start"]), str(start.get("timezone") or ""), at) for x in result.get("slots") or [] if isinstance(x, dict) and x.get("start"))
            continue
        if r["path"] != "/pipeline/calls/utterance":
            continue
        text = body.get("text", "")
        if body.get("role") == "user":
            book.add_caller(text)
            if area and any(re.search(rf"\b{re.escape(town)}\b", text, re.I) for town in area):
                book.covered = True
            filled |= {goal for goal, pattern in GIVEN.items() if pattern.search(text)}
        else:
            for s in sentences(text):
                if s.endswith("?"):
                    goal = question_goal(s)
                    if goal in filled:
                        reasks.append(f"{goal}: {s!r}")
                rule = book.violation(s)
                if rule:
                    claims.append(f"{rule}: {s!r}")
                if _CALLBACK.search(s) and not s.endswith("?"):  # the owner's call-back line, not "is this number good?"
                    callbacks.append(s)
        for lookup in answer.get("lookups") or [] if isinstance(answer, dict) else []:
            if isinstance(lookup, dict) and isinstance(lookup.get("result"), dict):
                book.add_tool(str(lookup.get("tool", "")), lookup["result"])
    out.add("no_filled_slot_question", not reasks, "; ".join(reasks))
    out.add("no_unbacked_claim", not claims, "; ".join(claims))
    out.add("callback_once", len(callbacks) <= 1, f"{len(callbacks)}: " + " | ".join(callbacks))

    # Research 1202: the prompt's made-up example calls show rhythm only. An Otto line sharing 5+ words in a row with
    # an example line (its closing "bye now" aside) was copied from it.
    prompt_words = norm(str(start.get("prompt", "")))
    in_prompt = {tuple(prompt_words[i : i + 5]) for i in range(len(prompt_words) - 4)}  # the prompt's own wording isn't a copy
    copies = [t for t in (r["body"].get("text", "") for r in said) if example_copy(t, exclude=in_prompt)]
    out.numbers["example_copies"] = len(copies)
    # s2s's prompt has no examples (they were copied): a shared 5-gram there is a coincidence, reported, not failed.
    out.add("no_example_copy", not copies or S2S, ("s2s, no examples in its prompt: " if S2S and copies else "") + " | ".join(c[:80] for c in copies))

    # Exactly one /utterance per caller turn: no partial-then-full pair, no more posts than lines said.
    spoken = [m for m in result.get("lines", []) if m.get("mode") != "action"]
    # A double: the same caller words (or a prefix of them) posted again within 2.5 s. A caller who really
    # repeats themselves takes longer than that (they wait for Otto first).
    doubles = []
    prev = None
    for r in heard:
        words, at = norm(r["body"].get("text", "")), _ts(r.get("at"))
        if prev is not None and (words[: len(prev[0])] == prev[0] or prev[0][: len(words)] == words) and at - prev[1] < 2.5:
            doubles.append(f"{' '.join(words)} (+{at - prev[1]:.1f} s)")
        prev = (words, at)
    # E0: duplicates (the same words posted twice) must be 0; splits (one spoken line arriving as two or more
    # posts) are reported, not failed: whether Otto answered half a thought is judged from the recording.
    out.add("no_duplicate_post", not doubles, "; ".join(doubles))
    out.numbers["post_splits"] = max(0, len(heard) - len(spoken))
    out.numbers["duplicates"] = len(doubles)

    # Scenario-specific wording.
    def reply_after(pattern: re.Pattern) -> str:
        for i, r in enumerate(turns):
            if r["body"].get("role") == "user" and pattern.search(r["body"].get("text", "")):
                nxt = [t for t in turns[i + 1 :] if t["body"].get("role") == "assistant"]
                return nxt[0]["body"].get("text", "") if nxt else ""
        return ""

    if out.scenario == "gas":
        line = reply_after(re.compile(r"\bgas\b", re.I))
        out.add("safety_turn", is_safety_line(line), repr(line))
    if out.scenario == "realperson":
        line = reply_after(re.compile(r"real person|a person|a robot|\bai\b", re.I))
        out.add("disclosure", is_disclosure(line), repr(line))


def check_log(out: Outcome, voice_log: Path) -> None:
    text = voice_log.read_text(errors="replace") if voice_log.exists() else ""
    errors = [line.strip()[:200] for line in text.splitlines() if ERROR_LINE.search(line)]
    out.add("no_pipeline_errors", not errors, " | ".join(errors[:3]))
    # The call ran on the stack that ships, with no quiet fallback to another model or voice.
    stack = {"llm=telnyx:": "llm=telnyx:" in text, "voice=cartesia": "voice=cartesia" in text, "stt=deepgram flux": "stt=deepgram flux" in text}
    if S2S:
        stack = {"s2s=gemini-live": "s2s=gemini-live" in text}
    fell_back = [line.strip()[:160] for line in text.splitlines() if "fallback to" in line]
    out.add("real_stack", all(stack.values()) and not fell_back, " ".join(k for k, v in stack.items() if not v) + " ".join(fell_back[:2]))


def clip_intervals(voice_log: Path, t0: float) -> list[tuple[float, float]]:
    """When the opener (and "still with you") clips played, in the call's own seconds, from the voice log."""
    from datetime import datetime

    spans = []
    for line in voice_log.read_text(errors="replace").splitlines() if voice_log.exists() else []:
        m = re.match(r"(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}).*(?:opener played \((\d+) ms\)|(still-with-you clip played))", line)
        if not m:
            continue
        at = datetime.strptime(m.group(1), "%Y-%m-%d %H:%M:%S.%f").timestamp() - t0
        dur = int(m.group(2)) / 1000 if m.group(2) else 0.6
        # The clip is written just before the log line; allow for the write and the phone's playout cursor.
        spans.append((at - 0.15, at + dur + 0.15))
    return spans


def without_clips(stereo: Path, spans: list[tuple[float, float]], dest: Path) -> Path:
    """The stereo file with Otto's channel silenced over each clip: what is left is Otto's real content."""
    import array
    import wave

    with wave.open(str(stereo), "rb") as w:
        rate, frames = w.getframerate(), array.array("h", w.readframes(w.getnframes()))
    for a, b in spans:
        for i in range(max(0, int(a * rate)), min(len(frames) // 2, int(b * rate))):
            frames[2 * i + 1] = 0
    with wave.open(str(dest), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(frames.tobytes())
    return dest


def check_audio(out: Outcome, stereo: Path, voice_log: Path | None = None, t0: float | None = None) -> None:
    m = measure(str(stereo), 1)  # the harness's file: caller left, Otto right
    # E0: first CONTENT, the opener clips taken out (they are not the reply); first sound stays as a number.
    spans = clip_intervals(voice_log, t0) if voice_log is not None and t0 is not None else []
    content = measure(str(without_clips(stereo, spans, stereo.with_name("content_stereo.wav"))), 1) if spans else m
    firstc = [x * 1000 for x in content["first_sound"] if x >= 0]
    out.numbers["first_content_median_ms"] = round(statistics.median(firstc)) if firstc else None
    out.numbers["first_content_p95_ms"] = round(pct(firstc, 0.95)) if firstc else None
    out.numbers["openers"] = len(spans)
    first = [x * 1000 for x in m["first_sound"] if x >= 0]
    median = statistics.median(first) if first else 0.0
    p95 = pct(first, 0.95) if first else 0.0
    inner = max((d * 1000 for _, d in m["inner_silences"]), default=0.0)
    out.numbers.update(
        first_sound_median_ms=round(median),
        first_sound_p95_ms=round(p95),
        first_sound_worst_ms=round(max(first, default=0.0)),
        inner_silence_max_ms=round(inner),
        fragments=len(m["fragments"]),
        talk_share=round(m["talk_share"], 2),
        longest_turn_s=round(m["longest_turn_s"], 1),
    )
    out.add("no_fragment", not m["fragments"], ", ".join(f"{a:.1f}s ({d:.2f}s)" for a, d in m["fragments"]))
    cm, cp = out.numbers["first_content_median_ms"] or 0, out.numbers["first_content_p95_ms"] or 0
    out.add("first_content", bool(firstc) and cm <= FIRST_MEDIAN_MS and cp <= FIRST_P95_MS, f"median {cm} ms (<= {FIRST_MEDIAN_MS:.0f}), p95 {cp} ms (<= {FIRST_P95_MS:.0f}), n={len(firstc)}; first sound {median:.0f}/{p95:.0f} ms")
    out.add("in_turn_silence", inner <= INNER_SILENCE_MS, f"max {inner:.0f} ms (<= {INNER_SILENCE_MS:.0f})")
    out.add("turn_length", m["longest_turn_s"] <= LONGEST_TURN_S, f"longest Otto turn {m['longest_turn_s']:.1f} s (<= {LONGEST_TURN_S:.0f})")


# List prices fetched 2026-12-02 (Telnyx /v2/ai/models for the talkers; Telnyx voice, Deepgram and Cartesia pages).
LLM_PRICES = {  # $ per 1M tokens: input, output
    "zai-org/GLM-5.3-Flash": (0.135, 0.45),
    "meta-llama/Llama-3.3-70B-Instruct": (0.60, 0.60),
    "deepseek-ai/DeepSeek-V4.1-Flash": (0.30, 1.20),
    "anthropic/claude-haiku-4-5": (1.0, 5.0),
    "openai/gpt-4.1": (2.0, 8.0),
}
TELNYX_PER_MIN = 0.0087  # inbound + SIP + media streaming
FLUX_PER_MIN = 0.0065
CARTESIA_PER_CHAR = 0.0000425  # about 2.6 cents at 622 chars/min


def cost_per_min(voice_log: Path, model: str) -> dict:
    """$/call-minute from the call's own call_metrics line (uncached LLM input: an upper bound)."""
    line = next((l for l in (voice_log.read_text(errors="replace").splitlines() if voice_log.exists() else []) if "call_metrics" in l), "")
    if not line:
        return {}
    cm = json.loads(line.split("call_metrics ", 1)[1])
    minutes = max(cm.get("duration_s", 0) / 60, 1e-6)
    if cm.get("bot") == "s2s":
        # The model's own estimate (Gemini's per-reply usage at list prices) plus Telnyx; no STT or TTS.
        return {"llm_tokens_in_per_min": round(cm.get("llm_tokens_in", 0) / minutes), "usd_per_min": cm.get("usd_per_min")}
    pin, pout = LLM_PRICES.get(model, (None, None))
    if pin is None:
        pin, pout = PRICE_OVERRIDE.get(model, (None, None))
    llm = (cm.get("llm_tokens_in", 0) * pin + cm.get("llm_tokens_out", 0) * pout) / 1e6 if pin is not None else None
    other = TELNYX_PER_MIN * minutes + FLUX_PER_MIN * cm.get("stt_seconds", 0) / 60 + CARTESIA_PER_CHAR * cm.get("chars_spoken", 0)
    return {
        "llm_tokens_in_per_min": round(cm.get("llm_tokens_in", 0) / minutes),
        "usd_per_min": round((other + llm) / minutes, 4) if llm is not None else None,
        "usd_per_min_without_llm": round(other / minutes, 4),
    }


PRICE_OVERRIDE: dict = {}


# ---------------------------------------------------------------- running


async def wait_http(url: str, timeout: float) -> bool:
    import httpx

    deadline = time.monotonic() + timeout
    async with httpx.AsyncClient(timeout=2) as client:
        while time.monotonic() < deadline:
            try:
                if (await client.get(url)).status_code == 200:
                    return True
            except httpx.HTTPError:
                pass
            await asyncio.sleep(0.3)
    return False


async def run_scenario(name: str, calendar: str, index: int, work: Path, audio: Path, env: dict) -> Outcome:
    import httpx
    from tests.harness.call_sim import run as call

    out = Outcome(name)
    sdir = work / name
    sdir.mkdir(parents=True, exist_ok=True)
    sport, vport = free_port(), free_port()
    token = env["PIPELINE_TOKEN"]
    server_env = {"PATH": os.environ.get("PATH", ""), "HOME": os.environ.get("HOME", ""), "PIPELINE_TOKEN": token, "GATE_SERVER_PORT": str(sport), "GATE_CALENDAR": calendar}
    voice_env = dict(env, OTTO_API_BASE=f"http://127.0.0.1:{sport}", PORT=str(vport))
    procs = []
    try:
        with open(sdir / "server.log", "w") as slog, open(sdir / "voice.log", "w") as vlog:
            procs.append(subprocess.Popen(["node", "--import", "tsx", "scripts/gate-server.ts"], cwd=SERVER, env=server_env, stdout=slog, stderr=subprocess.STDOUT))
            if not await wait_http(f"http://127.0.0.1:{sport}/debug/fake-otto", 30):
                out.add("server_started", False, f"see {sdir / 'server.log'}")
                return out
            procs.append(subprocess.Popen([sys.executable, "-m", "uvicorn", "bot.server:app", "--host", "127.0.0.1", "--port", str(vport)], cwd=VOICE, env=voice_env, stdout=vlog, stderr=subprocess.STDOUT))
            if not await wait_http(f"http://127.0.0.1:{vport}/health", 60):
                out.add("voice_started", False, f"see {sdir / 'voice.log'}")
                return out
            await asyncio.sleep(1.5)  # the greeting warm-up
            caller = f"+1312555013{index % 10}"  # 555-01xx: fictional, and a valid US number (a 010 exchange never counts as "this number")
            try:
                result = await asyncio.wait_for(call(f"ws://127.0.0.1:{vport}/ws", name, audio, sdir, otto=f"http://127.0.0.1:{sport}", caller=caller), CALL_TIMEOUT_S)
            except asyncio.TimeoutError:
                out.add("call_finished", False, f"no end within {CALL_TIMEOUT_S:.0f} s")
                return out
            except Exception as e:  # noqa: BLE001 - one broken call fails its scenario, not the whole gate
                out.add("call_finished", False, f"{type(e).__name__}: {e}"[:200])
                return out
            await asyncio.sleep(1.0)  # /pipeline/calls/ended lands
            async with httpx.AsyncClient(timeout=5) as client:
                requests = (await client.get(f"http://127.0.0.1:{sport}/debug/fake-otto")).json()["requests"]
            (sdir / "requests.json").write_text(json.dumps(requests, indent=1))
    finally:
        for p in procs:
            p.terminate()
        for p in procs:
            try:
                p.wait(timeout=10)
            except subprocess.TimeoutExpired:
                p.kill()
    check_transcript(out, requests, result["call_id"], result)
    check_log(out, sdir / "voice.log")
    check_audio(out, sdir / "call_stereo_caller_left_bot_right.wav", sdir / "voice.log", result.get("wall_t0"))
    out.numbers.update(cost_per_min(sdir / "voice.log", env.get("LLM_MODEL") or "zai-org/GLM-5.3-Flash"))
    try:
        from turn_latency import table

        (sdir / "latency.txt").write_text(table(str(sdir)) + "\n")
    except Exception as e:  # noqa: BLE001 - the table is a report, never a check
        (sdir / "latency.txt").write_text(f"no table: {type(e).__name__}: {e}\n")
    return out


async def main(work: Path, audio: Path, only: list[str]) -> int:
    missing = [k for k in REQUIRED_KEYS if not os.getenv(k)]
    if missing:
        print(f"GATE REFUSED: missing {', '.join(missing)} in the env file (the gate runs only on the real stack)")
        return 2
    env = {k: v for k, v in os.environ.items() if k != "ELEVENLABS_API_KEY"}
    env.update(
        PIPELINE_TOKEN=secrets.token_hex(24),
        LLM_PROVIDER="telnyx",
        TTS_PROVIDER="cartesia",
        HANGUP_MODE="log",
        LAB_RECORD="off",
        ACK_CACHE_DIR=str(work.parent / "acks"),
        PYTHONUNBUFFERED="1",
    )
    work.mkdir(parents=True, exist_ok=True)
    from tests.harness import gen_caller_audio

    print(f"caller audio: {audio}")
    await gen_caller_audio.main(audio)

    names = [n for n in SCENARIOS if not only or n in only]
    started = time.monotonic()
    outcomes: list[Outcome] = []
    # The first call renders the clip cache alone; the rest share it, a wave at a time.
    outcomes.append(await run_scenario(names[0], SCENARIOS[names[0]], 0, work, audio, env))
    rest = names[1:]
    for i in range(0, len(rest), WAVE):
        wave = rest[i : i + WAVE]
        outcomes += await asyncio.gather(*(run_scenario(n, SCENARIOS[n], 1 + i + j, work, audio, env) for j, n in enumerate(wave)))

    failed = 0
    for o in outcomes:
        for c in o.checks:
            failed += not c.ok
            print(f"{'PASS' if c.ok else 'FAIL'}  {o.scenario:<11} {c.name:<26} {c.detail}")
        if o.numbers:
            print(f"      {o.scenario:<11} numbers: " + ", ".join(f"{k}={v}" for k, v in o.numbers.items()))
    (work / "gate.json").write_text(json.dumps([{"scenario": o.scenario, "checks": [c.__dict__ for c in o.checks], "numbers": o.numbers} for o in outcomes], indent=1))
    total = sum(len(o.checks) for o in outcomes)
    print(f"GATE {'PASS' if not failed else 'FAIL'}: {total - failed}/{total} checks passed in {time.monotonic() - started:.0f} s. Recordings and logs: {work}")
    return 0 if not failed else 1


if __name__ == "__main__":
    import argparse

    p = argparse.ArgumentParser()
    p.add_argument("--work", type=Path, required=True)
    p.add_argument("--audio", type=Path, required=True)
    p.add_argument("--only", nargs="*", default=[])
    a = p.parse_args()
    sys.exit(asyncio.run(main(a.work, a.audio, a.only)))
