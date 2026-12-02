from bot.context_trim import trim_messages


def call(i, name="check_availability"):
    return [
        {"role": "assistant", "tool_calls": [{"id": f"c{i}", "type": "function", "function": {"name": name, "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": f"c{i}", "content": '{"status": "ok", "windows": ["..."]}'},
    ]


def convo(turns: int) -> list[dict]:
    msgs = [{"role": "assistant", "content": "Maple Leaf Plumbing, this is Sam."}]
    for i in range(turns):
        msgs.append({"role": "user", "content": f"caller line {i}"})
        msgs.append({"role": "system", "content": f'Next step: next, ask the caller: "Q{i}?"'})
        msgs += call(i)
        msgs.append({"role": "assistant", "content": f"agent line {i}"})
    return msgs


def test_keeps_every_spoken_line():
    out = trim_messages(convo(10))
    said = [m["content"] for m in out if m["role"] in ("user", "assistant") and m.get("content")]
    assert said[0].startswith("Maple Leaf")
    assert all(f"caller line {i}" in said for i in range(10))
    assert all(f"agent line {i}" in said for i in range(10))


def test_drops_old_tool_pairs_and_hints():
    msgs = convo(10)
    out = trim_messages(msgs)
    tool_ids = [m["tool_call_id"] for m in out if m["role"] == "tool"]
    assert tool_ids == ["c7", "c8", "c9"]
    notes = [m for m in out if m["role"] == "system"]
    assert len(notes) == 2 and "Q9" in notes[-1]["content"]
    assert len(out) < len(msgs)


def test_pairs_stay_whole_and_emergency_kept():
    msgs = convo(6)
    msgs.insert(3, {"role": "system", "content": "EMERGENCY. Say this first: leave the house."})
    out = trim_messages(msgs)
    assert any("EMERGENCY" in str(m.get("content")) for m in out)
    calls = {tc["id"] for m in out if m.get("tool_calls") for tc in m["tool_calls"]}
    results = {m["tool_call_id"] for m in out if m["role"] == "tool"}
    assert calls == results


def test_short_call_untouched():
    msgs = convo(2)
    assert trim_messages(msgs) == msgs


async def test_provider_specific_messages_left_alone():
    """Gemini's tool turns are provider-specific objects, not dicts: the trimmer
    must pass the context through instead of failing every request."""
    from pipecat.frames.frames import LLMContextFrame
    from pipecat.processors.aggregators.llm_context import LLMContext, LLMSpecificMessage

    from bot.context_trim import ContextTrimmer

    msgs = [{"role": "user", "content": f"line {i}"} for i in range(6)]
    msgs.insert(3, LLMSpecificMessage(llm="google", message={"parts": []}))
    ctx = LLMContext(messages=msgs)
    trimmer = ContextTrimmer()
    pushed = []

    async def push(frame, direction=None):
        pushed.append(frame)

    trimmer.push_frame = push
    from pipecat.processors.frame_processor import FrameDirection

    await trimmer.process_frame(LLMContextFrame(context=ctx), FrameDirection.DOWNSTREAM)
    assert len(pushed) == 1
    assert len(ctx.get_messages()) == 7
