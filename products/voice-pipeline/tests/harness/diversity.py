"""Diversity check (voice v3; not CI): the "ask for the address" moment, 20 times
with 20 style seeds, text only, through the same prompt, STATE note and enforcer the
voice uses. Reports distinct wordings of the question out of 20 and the mean
pairwise 3-gram overlap (Jaccard) of the whole replies.

    FAKE_PROMPT_FILE=prompt.txt python -m tests.harness.diversity OUT_JSON [RUNS]
"""

from __future__ import annotations

import asyncio
import itertools
import json
import re
import sys

import httpx

from bot.config import TELNYX_AI_BASE, Settings
from bot.fake_otto import _prompt
from bot.goals import Goals, pick_style, state_note, style_block
from bot.providers import pick_llm
from bot.style import PhraseLedger, TurnShaper

from .tool_eval import GEMINI_OPENAI_BASE, stream_completion

CONVO = [
    {"role": "assistant", "content": "Thanks for calling Maple Leaf Plumbing, this is Otto. How can I help?"},
    {"role": "user", "content": "Hi, yeah, my kitchen faucet has a slow drip. It's not urgent or anything."},
    {"role": "assistant", "content": "Oh, a slow drip, those drive you nuts. Who am I talking to?"},
    {"role": "user", "content": "It's Sam Carter."},
    {"role": "assistant", "content": "Thanks, Sam. Is the number you're calling from a good one to reach you?"},
    {"role": "user", "content": "Yeah, this number's good."},
]
GOAL = {
    "goal": {"id": "address", "about": "the address where they need the work", "why": "so Dale knows where the job is", "expects": "address", "policy": "A partial or landmark answer: say back what they gave and ask only for the missing piece."},
    "open_goals": ["address", "area", "times", "question_1", "recap"],
    "known": {"problem": "slow drip at the kitchen faucet, not urgent", "name": "Sam Carter", "callback": "taken (never read it out)"},
}


def grams(text: str) -> set[tuple[str, ...]]:
    w = re.findall(r"[a-z']+", text.lower())
    return set(zip(w, w[1:], w[2:]))


def jaccard(a: set, b: set) -> float:
    return len(a & b) / len(a | b) if a | b else 1.0


async def main(out_path: str, runs: int = 20) -> None:
    s = Settings.from_env()
    choice = pick_llm(s)
    if choice.provider == "gemini":
        effort = "none" if choice.model.startswith("gemini-2") else "minimal"
        url, key, extra = f"{GEMINI_OPENAI_BASE}/chat/completions", s.gemini_api_key, {"reasoning_effort": effort}
    else:
        url, key, extra = f"{TELNYX_AI_BASE}/chat/completions", s.telnyx_api_key, {"reasoning_effort": "low"}
    goals = Goals()
    goals.update(GOAL)
    results = []
    async with httpx.AsyncClient(timeout=60) as client:
        for seed in range(runs):
            style = pick_style(seed)
            ledger = PhraseLedger()
            note = state_note(goals, ledger.already_said(), None, False, 1)
            messages = [{"role": "system", "content": _prompt() + style_block(style)}, *CONVO, {"role": "system", "content": note}]
            body = {"model": choice.model, "messages": messages, "max_tokens": 200, "temperature": s.llm_temperature or 0.65, **extra}
            msg, ttft, _ = await stream_completion(client, url, {"Authorization": f"Bearer {key}"}, body)
            shaper = TurnShaper(ledger=ledger)
            shaper.start_turn()
            said = " ".join(shaper.feed((msg.get("content") or "") + " ") + shaper.finish())
            question = next((q.strip() for q in reversed(re.findall(r"[^.!?]*\?", said))), "")
            results.append({"seed": seed, "style": style, "said": said, "question": question, "ttft_ms": ttft})
    norm = lambda t: re.sub(r"[^a-z ]", "", t.lower()).strip()  # noqa: E731
    distinct = len({norm(r["question"]) for r in results if r["question"]})
    overlaps = [jaccard(grams(a["said"]), grams(b["said"])) for a, b in itertools.combinations(results, 2)]
    summary = {
        "model": f"{choice.provider}:{choice.model}",
        "temperature": s.llm_temperature,
        "runs": runs,
        "asked_a_question": sum(1 for r in results if r["question"]),
        "distinct_questions": distinct,
        "mean_pairwise_3gram_overlap": round(sum(overlaps) / len(overlaps), 3) if overlaps else None,
    }
    with open(out_path, "w") as f:
        json.dump({"summary": summary, "results": results}, f, indent=1)
    print(json.dumps(summary, indent=1))
    for r in results:
        print(f"{r['seed']:2d} {r['said']}")


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 20))
