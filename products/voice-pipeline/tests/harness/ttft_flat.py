"""First-token time across a 12-turn call (voice v3 step 5; not CI): each turn is
sent twice, once as the whole history (the old way) and once shaped the way the
voice now sends it (last 4 turns, summary, STATE note: bot/context_trim.py).

    FAKE_PROMPT_FILE=prompt.txt python -m tests.harness.ttft_flat OUT_JSON
"""

from __future__ import annotations

import asyncio
import json
import sys

import httpx

from bot.config import TELNYX_AI_BASE, Settings
from bot.context_trim import shape_context
from bot.fake_otto import _prompt
from bot.goals import Goals, state_note
from bot.providers import pick_llm

from .tool_eval import GEMINI_OPENAI_BASE, stream_completion

LINES = [
    "Hi, yeah, my kitchen faucet has a slow drip. It's not urgent or anything.",
    "It's Sam Carter.",
    "Yeah, this number's good.",
    "Oh, and it's been going for about a week now, maybe longer.",
    "It's 42 Birch Lane in Lakeview.",
    "Is that something you guys usually fix the same day?",
    "Okay, makes sense.",
    "Just one small dog, she's friendly.",
    "The gate's unlocked, you can just come around the side.",
    "Honestly mornings are better for me.",
    "Do I need to be home for it?",
    "Nope, that's it. Thanks.",
]


async def main(out_path: str) -> None:
    s = Settings.from_env()
    choice = pick_llm(s)
    if choice.provider == "gemini":
        effort = "none" if choice.model.startswith("gemini-2") else "minimal"
        url, key, extra = f"{GEMINI_OPENAI_BASE}/chat/completions", s.gemini_api_key, {"reasoning_effort": effort}
    else:
        url, key, extra = f"{TELNYX_AI_BASE}/chat/completions", s.telnyx_api_key, {"reasoning_effort": "low"}
    headers = {"Authorization": f"Bearer {key}"}
    system = {"role": "system", "content": _prompt()}
    history: list[dict] = [{"role": "assistant", "content": "Thanks for calling Maple Leaf Plumbing, this is Otto. How can I help?"}]
    goals = Goals()
    goals.update({"goal": {"id": "name", "about": "their name", "why": "so Dale knows who to ask for", "expects": "name"}, "open_goals": ["name", "callback", "address"], "known": {}})
    rows = []
    async with httpx.AsyncClient(timeout=60) as client:
        for i, line in enumerate(LINES, 1):
            history.append({"role": "user", "content": line})
            # Old way: every message, every time, with a hint note per turn.
            full = [system, *history, {"role": "system", "content": f"Next step (say it in your own words, when it fits): turn {i}"}]
            shaped = [system, *shape_context(list(history), {}, lambda _e: state_note(goals, [], "the caller opened about a slow drip", False, 1))]
            row = {"turn": i}
            for name, msgs in (("full", full), ("shaped", shaped)):
                body = {"model": choice.model, "messages": msgs, "max_tokens": 120, "temperature": s.llm_temperature or 0.65, **extra}
                msg, ttft, _ = await stream_completion(client, url, headers, body)
                row[f"{name}_ttft_ms"] = ttft
                row[f"{name}_chars"] = sum(len(str(m.get("content") or "")) for m in msgs)
                if name == "shaped":
                    reply = msg.get("content") or "Okay."
            history.append({"role": "assistant", "content": reply})
            rows.append(row)
            print(json.dumps(row), flush=True)
    half = len(rows) // 2
    summary = {
        "model": f"{choice.provider}:{choice.model}",
        "full_ttft_first_half_ms": sorted(r["full_ttft_ms"] for r in rows[:half])[half // 2],
        "full_ttft_second_half_ms": sorted(r["full_ttft_ms"] for r in rows[half:])[half // 2],
        "shaped_ttft_first_half_ms": sorted(r["shaped_ttft_ms"] for r in rows[:half])[half // 2],
        "shaped_ttft_second_half_ms": sorted(r["shaped_ttft_ms"] for r in rows[half:])[half // 2],
        "full_chars_turn_12": rows[-1]["full_chars"],
        "shaped_chars_turn_12": rows[-1]["shaped_chars"],
    }
    with open(out_path, "w") as f:
        json.dump({"summary": summary, "rows": rows}, f, indent=1)
    print(json.dumps(summary, indent=1))


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1]))
