"""What the model is sent each turn (voice v3, step 5).

Real call 2's first token rose to 1.1-2.0 s by turns 9 to 11, with about 4,200
input tokens per request: the whole history went every time. A receptionist
glances at her notes, she doesn't re-read the call. So before each model request
(by the session, on every LLMContextFrame that reaches the model):

- the last KEEP_TURNS caller turns go verbatim, with what was said and done
  between them (tool calls and their results as whole pairs);
- anything older goes, except an emergency note; a one-line summary of it rides
  in the STATE note instead;
- system notes already acted on go; the newest NOTES_KEPT stay;
- a line the service spoke itself after a tool answered (the fast path) sits as
  an assistant turn right after that tool's result, in the order it was heard;
- one fresh STATE note (goals, what's known, what's been said) goes last, or just
  before the caller's newest line when that is the last message.

The prompt itself is the service's system instruction and is never touched.
Messages in a service's own format (Gemini thought signatures) travel with the
message they follow.
"""

from __future__ import annotations

from collections.abc import Callable

from pipecat.processors.aggregators.llm_context import LLMSpecificMessage

from .goals import STATE_MARK

KEEP_TURNS = 4
NOTES_KEPT = 2


def _is_tool_call(m) -> bool:
    return isinstance(m, dict) and m.get("role") == "assistant" and bool(m.get("tool_calls"))


def _role(m) -> str | None:
    return m.get("role") if isinstance(m, dict) else None


def _is_state(m) -> bool:
    return _role(m) in ("system", "developer") and str(m.get("content", "")).startswith(STATE_MARK)


def place_spoken(messages: list, spoken_after_tool: dict[str, str]) -> list:
    """Each fast-path line as an assistant turn right after its tool's result."""
    if not spoken_after_tool:
        return messages
    out: list = []
    for i, m in enumerate(messages):
        out.append(m)
        if _role(m) == "tool" and m.get("tool_call_id") in spoken_after_tool:
            text = spoken_after_tool[m["tool_call_id"]]
            nxt = messages[i + 1] if i + 1 < len(messages) else None
            if not (_role(nxt) == "assistant" and str(nxt.get("content") or "").strip() == text):
                out.append({"role": "assistant", "content": text})
    return out


def earlier_lines(messages: list, keep_turns: int = KEEP_TURNS) -> list[tuple[str, str]]:
    """The caller and agent lines that fall before the kept turns (for the summary)."""
    users = [i for i, m in enumerate(messages) if _role(m) == "user"]
    cutoff = users[-keep_turns] if len(users) >= keep_turns else 0
    return [
        (m["role"], str(m.get("content") or ""))
        for m in messages[:cutoff]
        if _role(m) in ("user", "assistant") and not _is_tool_call(m) and isinstance(m.get("content"), str)
    ]


def trim_messages(messages: list, keep_turns: int = KEEP_TURNS, notes_kept: int = NOTES_KEPT) -> list:
    # Group each service-specific message with the message before it.
    groups: list[list] = []
    for m in messages:
        if isinstance(m, LLMSpecificMessage) and groups:
            groups[-1].append(m)
        else:
            groups.append([m])
    heads = [g[0] for g in groups]
    users = [i for i, m in enumerate(heads) if _role(m) == "user"]
    cutoff = users[-keep_turns] if len(users) >= keep_turns else 0
    notes = [i for i, m in enumerate(heads) if _role(m) in ("system", "developer") and not _is_state(m)]
    keep_notes = set(notes[-notes_kept:]) | {i for i in notes if "EMERGENCY" in str(heads[i].get("content", ""))}
    body: list[list] = []
    for i, g in enumerate(groups):
        m = g[0]
        if _is_state(m):
            continue
        if _role(m) in ("system", "developer"):
            if i in keep_notes:
                body.append(g)
            continue
        if i < cutoff:
            continue
        body.append(g)
    flat = [m for g in body for m in g]
    # Never a tool result without its call (or a call without its results).
    call_ids = {tc.get("id") for m in flat if _is_tool_call(m) for tc in m["tool_calls"]}
    flat = [m for m in flat if _role(m) != "tool" or m.get("tool_call_id") in call_ids]
    result_ids = {m.get("tool_call_id") for m in flat if _role(m) == "tool"}
    flat = [m for m in flat if not _is_tool_call(m) or all(tc.get("id") in result_ids for tc in m["tool_calls"])]
    # The first message must not be a system note (Gemini takes messages[0] as the
    # instruction): notes ahead of the first caller or agent line move after it.
    lead = 0
    while lead < len(flat) and _role(flat[lead]) in ("system", "developer"):
        lead += 1
    if 0 < lead < len(flat):
        flat = flat[lead : lead + 1] + flat[:lead] + flat[lead + 1 :]
    return flat


def shape_context(
    messages: list,
    spoken_after_tool: dict[str, str],
    note: Callable[[list[tuple[str, str]]], str | None],
    keep_turns: int = KEEP_TURNS,
) -> list:
    """The whole step: spoken lines in place, old turns out, one fresh STATE note last."""
    placed = place_spoken(messages, spoken_after_tool)
    earlier = earlier_lines(placed, keep_turns)
    out = trim_messages(placed, keep_turns)
    text = note(earlier)
    if text:
        # Just before the caller's newest words when they are last (Gemini reads a
        # trailing note as the caller speaking), else last.
        at = len(out) - 1 if out and _role(out[-1]) == "user" else len(out)
        if at == 0:
            # Never first: Gemini rejects a request that opens with a system message
            # (the rule trim_messages keeps). After the caller's line instead.
            at = len(out)
        out.insert(at, {"role": "system", "content": text})
    return out
