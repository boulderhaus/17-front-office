"""Keep what is resent to the model each turn small.

On a real call the model's first token rose to 1.1-2.0 s by turns 9 to 11, with
about 4,200 input tokens per request. Old tool results (JSON) and system hints
already acted on are most of that. Before each model request this keeps:
- every caller and agent line (they carry the name, number and address);
- tool calls and their results from the last KEEP_TURNS caller turns only, as
  whole pairs, so every result still follows its call;
- the newest NOTES_KEPT system notes (the next step, an emergency) and any
  emergency note, dropping older hints.
The prompt itself is the service's system instruction and is never touched.
"""

from __future__ import annotations

from loguru import logger
from pipecat.frames.frames import Frame, LLMContextFrame
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor

KEEP_TURNS = 3
NOTES_KEPT = 2


def _is_tool_call(m: dict) -> bool:
    return m.get("role") == "assistant" and bool(m.get("tool_calls"))


def trim_messages(messages: list[dict], keep_turns: int = KEEP_TURNS, notes_kept: int = NOTES_KEPT) -> list[dict]:
    user_idx = [i for i, m in enumerate(messages) if m.get("role") == "user"]
    cutoff = user_idx[-keep_turns] if len(user_idx) >= keep_turns else 0
    notes = [i for i, m in enumerate(messages) if m.get("role") in ("system", "developer")]
    keep_notes = set(notes[-notes_kept:]) | {
        i for i in notes if "EMERGENCY" in str(messages[i].get("content", ""))
    }
    out: list[dict] = []
    for i, m in enumerate(messages):
        role = m.get("role")
        if role in ("system", "developer"):
            if i in keep_notes:
                out.append(m)
            continue
        if role == "tool" or _is_tool_call(m):
            if i >= cutoff:
                out.append(m)
            continue
        out.append(m)
    # Never leave a tool result without its call (or a call without results).
    call_ids = {tc.get("id") for m in out if _is_tool_call(m) for tc in m["tool_calls"]}
    out = [m for m in out if m.get("role") != "tool" or m.get("tool_call_id") in call_ids]
    result_ids = {m.get("tool_call_id") for m in out if m.get("role") == "tool"}
    out = [m for m in out if not _is_tool_call(m) or all(tc.get("id") in result_ids for tc in m["tool_calls"])]
    return out


class ContextTrimmer(FrameProcessor):
    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, LLMContextFrame):
            messages = frame.context.get_messages()
            if not all(isinstance(m, dict) for m in messages):
                # Provider-specific entries (Gemini keeps its own message objects for
                # tool turns): trimming around them could split a call from its
                # result, so this request goes as is.
                await self.push_frame(frame, direction)
                return
            trimmed = trim_messages(messages)
            if len(trimmed) < len(messages):
                frame.context.set_messages(trimmed)
                logger.info(f"context trimmed: {len(messages)} -> {len(trimmed)} messages")
        await self.push_frame(frame, direction)
