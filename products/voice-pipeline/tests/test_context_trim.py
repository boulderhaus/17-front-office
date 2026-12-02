"""Voice v3 step 5: the model gets the last few turns, a summary line and the
STATE note, and a fast-path line sits in the context as an assistant turn."""

from pipecat.processors.aggregators.llm_context import LLMSpecificMessage

from bot.context_trim import KEEP_TURNS, place_spoken, shape_context, trim_messages
from bot.goals import STATE_MARK


def call(i, name="check_availability"):
    return [
        {"role": "assistant", "tool_calls": [{"id": f"c{i}", "type": "function", "function": {"name": name, "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": f"c{i}", "content": '{"status": "ok", "windows": ["..."]}'},
    ]


def convo(turns: int) -> list[dict]:
    msgs = [{"role": "assistant", "content": "Maple Leaf Plumbing, this is Otto."}]
    for i in range(turns):
        msgs.append({"role": "user", "content": f"caller line {i}"})
        msgs.append({"role": "system", "content": f"note {i}"})
        msgs += call(i)
        msgs.append({"role": "assistant", "content": f"agent line {i}"})
    return msgs


def test_keeps_the_last_turns_verbatim_and_drops_older_ones():
    out = trim_messages(convo(10))
    said = [m["content"] for m in out if m["role"] in ("user", "assistant") and m.get("content")]
    assert [f"caller line {i}" for i in range(10 - KEEP_TURNS, 10)] == [s for s in said if s.startswith("caller")]
    assert "caller line 0" not in said and "Maple Leaf Plumbing, this is Otto." not in said
    tool_ids = [m["tool_call_id"] for m in out if m["role"] == "tool"]
    assert tool_ids == [f"c{i}" for i in range(10 - KEEP_TURNS, 10)]
    notes = [m for m in out if m["role"] == "system"]
    assert len(notes) == 2 and notes[-1]["content"] == "note 9"
    assert out[0]["role"] != "system"


def test_size_stays_flat_as_the_call_grows():
    sizes = [len(str(trim_messages(convo(n)))) for n in (4, 8, 12, 20)]
    assert max(sizes) - min(sizes) < 120


def test_pairs_stay_whole_and_emergency_kept_but_never_first():
    msgs = convo(6)
    msgs.insert(1, {"role": "system", "content": "EMERGENCY. Say this first: leave the house."})
    out = trim_messages(msgs)
    assert any("EMERGENCY" in str(m.get("content")) for m in out)
    assert out[0]["role"] != "system"
    calls = {tc["id"] for m in out if m.get("tool_calls") for tc in m["tool_calls"]}
    results = {m["tool_call_id"] for m in out if m["role"] == "tool"}
    assert calls == results


def test_short_call_untouched():
    msgs = convo(2)
    assert trim_messages(msgs) == msgs


def test_provider_specific_messages_travel_with_their_message():
    msgs = convo(6)
    # A Gemini thought signature after the oldest agent line (dropped with it) and after the newest (kept).
    msgs.insert(6, LLMSpecificMessage(llm="google", message={"old": True}))
    msgs.append(LLMSpecificMessage(llm="google", message={"new": True}))
    out = trim_messages(msgs)
    specific = [m.message for m in out if isinstance(m, LLMSpecificMessage)]
    assert specific == [{"new": True}]


def test_a_fast_path_line_is_an_assistant_turn_right_after_its_tool_result():
    """Review item: the line the service spoke itself lands in the model's context,
    in order, as an assistant turn (and only once)."""
    msgs = convo(1) + call(7, "check_service_area") + [{"role": "user", "content": "okay"}]
    placed = place_spoken(msgs, {"c7": "Good news, you're in our area."})
    i = next(i for i, m in enumerate(placed) if m.get("tool_call_id") == "c7")
    assert placed[i + 1] == {"role": "assistant", "content": "Good news, you're in our area."}
    assert placed[i + 2] == {"role": "user", "content": "okay"}
    assert place_spoken(placed, {"c7": "Good news, you're in our area."}) == placed


def test_one_fresh_state_note_goes_last():
    msgs = convo(3)
    out = shape_context(msgs, {}, lambda earlier: f"{STATE_MARK} one")
    assert out[-1]["content"].endswith("one")
    out = shape_context(out + [{"role": "user", "content": "next"}], {}, lambda earlier: f"{STATE_MARK} two")
    states = [m for m in out if str(m.get("content", "")).startswith(STATE_MARK)]
    assert len(states) == 1 and states[0]["content"].endswith("two")
    # The caller's newest words stay last; the note sits just before them.
    assert out[-1] == {"role": "user", "content": "next"} and out[-2] is states[0]


def test_review_d6_the_state_note_is_never_the_first_message():
    out = shape_context([{"role": "user", "content": "hi"}], {}, lambda earlier: f"{STATE_MARK} x")
    assert out[0]["role"] == "user" and out[-1]["content"].startswith(STATE_MARK)
