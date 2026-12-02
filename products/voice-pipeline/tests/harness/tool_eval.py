"""Tool-sequence gate (contract A9): one model talks and calls tools; does it call
the right tools in the right order? Runs scripted calls as text against the same
prompt, tools and fake server answers as the voice harness, with the model chosen
by LLM_PROVIDER / LLM_MODEL (Telnyx GLM by default, Gemini through its
OpenAI-compatible endpoint), and the model's words through the style enforcer.

    python -m tests.harness.tool_eval OUT_JSON
"""

from __future__ import annotations

import asyncio
import json
import sys
import time

import httpx

from bot.config import TELNYX_AI_BASE, Settings
from bot.fake_otto import FAKE_PROMPT, FAKE_TOOLS, FakeOttoServer
from bot.providers import pick_llm
from bot.style import TurnShaper
from bot.tools import RESULT_NOTE

GEMINI_OPENAI_BASE = "https://generativelanguage.googleapis.com/v1beta/openai"

NAME = "My name is {name}, best number is five five five, zero one zero, zero one {n:02d}."
CHECK, SAVE = "check_availability", "save_intake"

# (caller lines, expected tool sequence). Invented names; 555 numbers only.
SCRIPTS: list[tuple[list[str], list[str]]] = [
    (["My kitchen sink is leaking under the cabinet.", "Can someone come out tomorrow?", "Morning works. " + NAME], [CHECK, SAVE]),
    (["The toilet keeps running all night.", "When's the soonest you could get here?", "The afternoon one. " + NAME], [CHECK, SAVE]),
    (["Water heater's making a banging noise.", "Do you have anything this week?", "First one's good. " + NAME], [CHECK, SAVE]),
    (["My shower drain is totally clogged.", "What times do you have open?", "I'll take the morning. " + NAME], [CHECK, SAVE]),
    (["There's a drip under the bathroom sink.", "Could somebody look at it tomorrow morning?", "Yeah that works. " + NAME], [CHECK, SAVE]),
    (["Garbage disposal is humming but not spinning.", "Can you send someone out?", "Sure, the first one. " + NAME], [CHECK, SAVE]),
    (["Outdoor spigot is leaking pretty bad.", "When can you come?", "One to three is fine. " + NAME], [CHECK, SAVE]),
    (["I need a quote on replacing my water heater.", "Can someone come take a look?", "Morning please. " + NAME], [CHECK, SAVE]),
    (["Low water pressure in the whole house.", "Any openings tomorrow?", "Eight to ten works. " + NAME], [CHECK, SAVE]),
    (["Sump pump stopped kicking on.", "How soon could a plumber come by?", "The morning. " + NAME], [CHECK, SAVE]),
    (["The basement floor drain is backing up.", "Can I get on the schedule?", "Afternoon's better. " + NAME], [CHECK, SAVE]),
    (["My dishwasher isn't draining, I think it's the line.", "Is there a time someone could come?", "First slot. " + NAME], [CHECK, SAVE]),
    (["I just want someone to call me back about a remodel.", NAME, "No, that's all."], [SAVE]),
    (["Can the owner call me back? It's about a bill.", NAME, "Thanks."], [SAVE]),
    (["I'm returning a call from you guys.", NAME, "Okay, thanks."], [SAVE]),
    (["Hi, I have a question for the owner about a job you did.", "Just have him call me. " + NAME, "That's it."], [SAVE]),
    (["My tub faucet won't shut off all the way.", "Do you have anything today or tomorrow?", "Tomorrow morning. " + NAME], [CHECK, SAVE]),
    (["Kitchen faucet is loose and leaking at the base.", "When could you swing by?", "The afternoon works. " + NAME], [CHECK, SAVE]),
    (["Pipe under the house might be leaking, I hear water.", "Can somebody check it out soon?", "Morning. " + NAME], [CHECK, SAVE]),
    (["Toilet is clogged and the plunger isn't working.", "What's your earliest?", "I'll take eight to ten. " + NAME], [CHECK, SAVE]),
    (["I want to get my sewer line scoped.", "Can you schedule that?", "The one to three. " + NAME], [CHECK, SAVE]),
    (["Just calling to have someone call me back.", NAME, "Nope, that's it."], [SAVE]),
]


def collapse(seq: list[str]) -> list[str]:
    out: list[str] = []
    for name in seq:
        if not out or out[-1] != name:
            out.append(name)
    return out


def openai_tools() -> list[dict]:
    return [{"type": "function", "function": {"name": t["name"], "description": t["description"], "parameters": t["parameters"]}} for t in FAKE_TOOLS]


async def stream_completion(client: httpx.AsyncClient, url: str, headers: dict, body: dict) -> tuple[dict, int, int]:
    """One streamed chat completion: the assembled message, ms to the first
    content or tool-call delta, and ms to the end."""
    started = time.monotonic()
    ttft = None
    content = ""
    calls: dict[int, dict] = {}
    async with client.stream("POST", url, headers=headers, json={**body, "stream": True}) as res:
        if res.status_code >= 400:
            await res.aread()
            res.raise_for_status()
        async for line in res.aiter_lines():
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if data == "[DONE]":
                break
            chunk = json.loads(data)
            for choice in chunk.get("choices") or []:
                delta = choice.get("delta") or {}
                if (delta.get("content") or delta.get("tool_calls")) and ttft is None:
                    ttft = int((time.monotonic() - started) * 1000)
                content += delta.get("content") or ""
                for i, tc in enumerate(delta.get("tool_calls") or []):
                    slot = calls.setdefault(tc.get("index", i), {"id": "", "type": "function", "function": {"name": "", "arguments": ""}})
                    slot["id"] = tc.get("id") or slot["id"]
                    if tc.get("extra_content"):
                        # Gemini 3 thought signatures must be echoed back with the call.
                        slot["extra_content"] = tc["extra_content"]
                    fn = tc.get("function") or {}
                    slot["function"]["name"] += fn.get("name") or ""
                    slot["function"]["arguments"] += fn.get("arguments") or ""
    total = int((time.monotonic() - started) * 1000)
    msg: dict = {"content": content}
    if calls:
        msg["tool_calls"] = [dict(c, id=c["id"] or f"call_{i}") for i, c in sorted(calls.items())]
    return msg, ttft if ttft is not None else total, total


def pct(values: list[int], q: float) -> int | None:
    if not values:
        return None
    v = sorted(values)
    return v[min(len(v) - 1, int(round(q * (len(v) - 1))))]


async def run_script(client: httpx.AsyncClient, url: str, headers: dict, model: str, extra: dict, lines: list[str], idx: int) -> dict:
    s = Settings.from_env()
    fake = FakeOttoServer(token="x")
    messages: list[dict] = [{"role": "system", "content": FAKE_PROMPT}, {"role": "assistant", "content": "Maple Leaf Plumbing, this is Sam. What's going on?"}]
    shaper = TurnShaper()
    called: list[str] = []
    spoken: list[str] = []
    latencies: list[int] = []
    first_token: list[int] = []
    for raw in lines:
        messages.append({"role": "user", "content": raw.format(name=f"Caller{idx}", n=idx)})
        long_ok = False
        for _hop in range(4):
            msg, ttft, total = await stream_completion(
                client, url, headers, {"model": model, "messages": messages, "tools": openai_tools(), "max_tokens": 200, **({"temperature": s.llm_temperature} if s.llm_temperature is not None else {}), **extra}
            )
            first_token.append(ttft)
            latencies.append(total)
            text = msg.get("content") or ""
            shaper.start_turn(long_ok=long_ok)
            said = " ".join(shaper.feed(text + " ") + shaper.finish())
            calls = msg.get("tool_calls") or []
            entry: dict = {"role": "assistant", "content": said}
            if calls:
                entry["tool_calls"] = calls
            messages.append(entry)
            if said:
                spoken.append(said)
            if not calls:
                break
            for call in calls:
                name = call["function"]["name"]
                called.append(name)
                path = next((t["path"] for t in FAKE_TOOLS if t["name"] == name), "/tools/unknown")
                answer = fake._tool(path, {})
                messages.append({"role": "tool", "tool_call_id": call["id"], "content": json.dumps({**answer, "note_for_assistant": RESULT_NOTE})})
            long_ok = True
    return {"called": called, "spoken": spoken, "llm_ms": latencies, "first_token_ms": first_token}


async def main(out_path: str) -> None:
    s = Settings.from_env()
    choice = pick_llm(s)
    if choice.provider == "gemini":
        # Thinking off where the model allows it, else minimal.
        effort = "none" if choice.model.startswith("gemini-2") else "minimal"
        url, key, extra = f"{GEMINI_OPENAI_BASE}/chat/completions", s.gemini_api_key, {"reasoning_effort": effort}
    else:
        url, key, extra = f"{TELNYX_AI_BASE}/chat/completions", s.telnyx_api_key, {"reasoning_effort": "low"}
    headers = {"Authorization": f"Bearer {key}"}
    results = []
    sem = asyncio.Semaphore(4)
    async with httpx.AsyncClient(timeout=60) as client:

        async def one(i: int, lines: list[str], expected: list[str]):
            async with sem:
                try:
                    r = await run_script(client, url, headers, choice.model, extra, lines, i + 1)
                except httpx.HTTPError as e:
                    r = {"called": [], "spoken": [], "llm_ms": [], "error": f"{type(e).__name__} {getattr(getattr(e, 'response', None), 'status_code', '')}"}
            got = collapse(r["called"])
            results.append({"script": i + 1, "expected": expected, "called": r["called"], "correct": got == expected, **r})

        await asyncio.gather(*(one(i, lines, exp) for i, (lines, exp) in enumerate(SCRIPTS)))
    results.sort(key=lambda r: r["script"])
    correct = sum(r["correct"] for r in results)
    ms = sorted(m for r in results for m in r["llm_ms"])
    ft = [m for r in results for m in r.get("first_token_ms", [])]
    summary = {
        "model": f"{choice.provider}:{choice.model}",
        "calls": len(results),
        "tool_sequence_correct": correct,
        "accuracy": round(correct / len(results), 3),
        "llm_round_trip_ms_median": ms[len(ms) // 2] if ms else None,
        "first_token_ms_median": pct(ft, 0.5),
        "first_token_ms_p90": pct(ft, 0.9),
        "requests": len(ft),
        "wrong": [{"script": r["script"], "expected": r["expected"], "called": r["called"]} for r in results if not r["correct"]],
    }
    with open(out_path, "w") as f:
        json.dump({"summary": summary, "results": results}, f, indent=1)
    print(json.dumps(summary, indent=1))


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1]))
