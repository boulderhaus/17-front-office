"""baseline-0 (bot/baseline.py): the prompt, the tool answers the model sees, book_slot's address rule, the settings."""

from bot.baseline import (
    SAFETY,
    TURN_RULES,
    address_checked,
    baseline_prompt,
    eot_timeout_ms,
    llm_extra,
    model_view,
)

PROMPT = """# Role
You are Otto, answering the phone at North Star Heating.

# Goals, not a script
- problem: what's going on
Each turn a STATE note says what's known, what's open, the next goal and why, what you've said. Follow it; never read it out.

# How you talk
- Don't open two turns the same way or reuse what the STATE note says you've said.

# Tools
- Never say a price, an open time or whether an address is covered unless a tool returned it on this call.
- The office checks the area and then the calendar itself; results reach you already said. Look up only another place.
- already_said in a result: the caller just heard it. ok=false: don't call that tool again.
- request_human only when they ask for a person or the owner, with their exact words.
- The office takes notes from what the caller says: there's no save step.

# Safety
Gas or smoke smell: first tell them to leave. Then only their name, number and where they are, and goodbye.

# Facts
Booking hours are weekdays 8 AM to 5 PM. Price labels for get_approved_answer: Service call. Today is Wednesday."""


def test_prompt_drops_steering_and_office_lines_and_adds_the_rules():
    p = baseline_prompt(PROMPT)
    assert "STATE" not in p
    assert "The office" not in p and "already_said" not in p and "request_human" not in p and "get_approved_answer" not in p
    assert "Don't open two turns the same way." in p
    assert "- book_slot only after they pick" in p and "- save_intake once you have" in p
    assert SAFETY in p and "first tell them to leave. Then" not in p
    assert TURN_RULES in p and p.index(TURN_RULES) < p.index("# Facts")
    assert p.rstrip().endswith("Today is Wednesday.")
    # The shop's own facts stay.
    assert "Booking hours are weekdays 8 AM to 5 PM." in p


def test_prompt_without_the_sections_still_gets_rules_and_safety():
    p = baseline_prompt("# Role\nYou are Otto.")
    assert TURN_RULES in p and SAFETY in p


def test_book_slot_address_must_be_one_the_area_check_ran_on():
    checked = ["42 Birch Lane, Lakeview IL"]
    assert address_checked("42 Birch Lane in Lakeview IL", checked)
    assert address_checked("42 birch lane, lakeview", checked)
    assert not address_checked("Springfield IL", checked)
    assert not address_checked("17 Oak Street, Lakeview IL", checked)
    assert not address_checked("", checked)
    assert not address_checked("42 Birch Lane", [])


def test_the_model_sees_facts_not_the_servers_steering():
    raw = {
        "status": "covered",
        "message": 'The address is inside the owner-configured service area. Continue intake. Next, ask the caller in these words: "Is this number good?"',
        "say": "Good news, you're in our area.",
        "say_variants": ["x"],
        "goal": {"id": "callback"},
        "known": {"name": "Sam"},
        "open_goals": ["callback"],
        "next_question": "Ask the caller next",
        "expects": "yes_no",
        "wrap_up": False,
    }
    view = model_view("check_service_area", raw)
    assert view == {"status": "covered", "message": "The address is inside the owner-configured service area. Continue intake.", "wrap_up": False}
    slots = model_view("check_availability", {"status": "available", "slots": [{"start": "2026-12-03T14:00:00Z"}], "spokenSummary": "tomorrow at 8 AM", "goal": {}})
    assert set(slots) == {"status", "slots", "spokenSummary"}


def test_llm_extra_and_eot_timeout(monkeypatch):
    monkeypatch.delenv("LLM_API_KEY_REF", raising=False)
    assert llm_extra("Qwen/Qwen3.8-27B") == {"reasoning_effort": "none"}
    assert llm_extra("anthropic/claude-haiku-4-5") == {}
    monkeypatch.setenv("LLM_API_KEY_REF", "openai")
    assert llm_extra("openai/gpt-4.1") == {"extra_body": {"api_key_ref": "openai"}}
    monkeypatch.setenv("BASELINE_EOT_TIMEOUT_MS", "5000")
    assert eot_timeout_ms() == 1200
    monkeypatch.setenv("BASELINE_EOT_TIMEOUT_MS", "900")
    assert eot_timeout_ms() == 1000
    monkeypatch.delenv("BASELINE_EOT_TIMEOUT_MS")
    assert eot_timeout_ms() == 1000


def test_short_first_sentence_waits_for_the_next():
    import asyncio

    from pipecat.services.cartesia.tts import CartesiaTTSService

    from bot.baseline import ShortSentenceHold, hold_short_sentences

    tts = CartesiaTTSService(api_key="k", settings=CartesiaTTSService.Settings(voice="v", model="sonic-3.6"))
    hold_short_sentences(tts)
    agg = tts._text_aggregator
    assert isinstance(agg, ShortSentenceHold)

    async def run(tokens):
        out = []
        for t in tokens:
            async for a in agg.aggregate(t):
                out.append(a.text)
        rest = await agg.flush()
        return out + ([rest.text] if rest else [])

    assert asyncio.run(run(["Thanks", ", Sam", ".", " And is this the best", " number for you", "?"])) == ["Thanks, Sam. And is this the best number for you?"]
    assert asyncio.run(run(["We have two openings today at one and four.", " Which works?"])) == ["We have two openings today at one and four.", "Which works?"]
    assert asyncio.run(run(["Bye, Sam!"])) == ["Bye, Sam!"]


def test_cut_off_fragment_leaves_the_context_but_not_a_whole_sentence():
    from pipecat.processors.aggregators.llm_context import LLMContext

    from bot.baseline import BaselineCall

    call = BaselineCall.__new__(BaselineCall)
    call.context = LLMContext(messages=[{"role": "user", "content": "Okay."}, {"role": "assistant", "content": "I've got two"}])
    assert call.forget_cut_fragment("I've got two")
    assert [m["content"] for m in call.context.get_messages()] == ["Okay."]
    call.context = LLMContext(messages=[{"role": "assistant", "content": "Got it, thanks."}])
    assert not call.forget_cut_fragment("Got it, thanks.")
    assert len(call.context.get_messages()) == 1


def test_book_slot_has_no_fee_question():
    from bot.baseline import baseline_tools
    from bot.otto_api import CallStart, ToolSpec

    start = CallStart.from_json({"tools": [{"name": "book_slot", "path": "/tools/book", "parameters": {"type": "object", "properties": {"slot_start": {}, "diagnostic_fee_accepted": {"type": "boolean"}}, "required": ["slot_start", "diagnostic_fee_accepted"]}}]})
    book = next(t for t in baseline_tools(start) if t.name == "book_slot")
    assert "diagnostic_fee_accepted" not in book.parameters["properties"] and book.parameters["required"] == ["slot_start"]
    assert isinstance(book, ToolSpec)


def test_callback_promise_is_noticed_and_questions_are_not():
    import asyncio

    from bot.baseline import BaselineCall

    call = BaselineCall.__new__(BaselineCall)
    call.callback_said, call.ending, call._hangup = False, False, None
    call.transcript = type("T", (), {"add": lambda *a: None})()
    call.post = lambda *a: None
    asyncio.run(call.on_assistant_line("Is this the best number to call you back on?"))
    assert not call.callback_said
    asyncio.run(call.on_assistant_line("I've put in the request, and the owner will call you back to confirm."))
    assert call.callback_said
