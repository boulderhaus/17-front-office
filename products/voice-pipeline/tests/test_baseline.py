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
    assert "- book_slot only after they pick" in p and "- save_intake once, together with your goodbye line" in p
    assert "no words before the call" in p and "Never repeat a cut-off fragment" in p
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
    assert view == {"status": "covered", "message": "The address is inside the owner-configured service area.", "wrap_up": False}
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
    monkeypatch.setenv("BASELINE_EOT_TIMEOUT_MS", "800")
    assert eot_timeout_ms() == 800
    monkeypatch.setenv("BASELINE_EOT_TIMEOUT_MS", "100")
    assert eot_timeout_ms() == 500
    monkeypatch.delenv("BASELINE_EOT_TIMEOUT_MS")
    assert eot_timeout_ms() == 1000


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
    call.promise_nudged, call.tool_since_user, call.worker, call.stub_nudged = False, False, None, False
    call.transcript = type("T", (), {"add": lambda *a: None})()
    call.post = lambda *a: None
    asyncio.run(call.on_assistant_line("Is this the best number to call you back on?"))
    assert not call.callback_said
    asyncio.run(call.on_assistant_line("I've put in the request, and the owner will call you back to confirm."))
    assert call.callback_said


def test_open_times_go_in_the_prompt_with_their_exact_starts():
    from bot.baseline import open_times_text

    got = {"status": "available", "spokenSummary": "Tomorrow at 8 AM or 1 PM.", "slots": [{"start": "2026-12-03T14:00:00.000Z", "end": "x"}, {"start": "2026-12-03T19:00:00.000Z", "end": "y"}]}
    text = open_times_text(got)
    assert text.startswith("Tomorrow at 8 AM or 1 PM.") and "2026-12-03T14:00:00.000Z; 2026-12-03T19:00:00.000Z" in text
    assert open_times_text({"status": "pending", "slots": []}) is None
    p = baseline_prompt(PROMPT, text)
    assert p.rstrip().endswith("2026-12-03T19:00:00.000Z") and "offer the open times below" in p and "check_availability once" not in p


def test_pending_booking_and_save_answers_carry_no_steering():
    pending = model_view("book_slot", {"status": "pending", "message": "No owner-approved diagnostic fee is configured. Queue owner confirmation instead of booking."})
    assert "diagnostic fee" not in pending["message"] and "never mention a call back again" in pending["message"]
    saved = model_view("save_intake", {"status": "saved", "missing": ["service_category"], "next_question": "x"})
    assert saved == {"status": "saved"}
    area = model_view("check_service_area", {"status": "covered", "message": "The address is inside the owner-configured service area. Continue intake."})
    assert area["message"] == "The address is inside the owner-configured service area."


def test_tts_mode_switch(monkeypatch):
    from bot import providers
    from bot.baseline import build_tts
    from bot.config import Settings

    choice = providers.TTSChoice("cartesia", "v", model="sonic-3.6")
    monkeypatch.delenv("BASELINE_TTS_TOKENS", raising=False)
    tts = build_tts(Settings.from_env(), choice)
    assert str(tts._text_aggregation_mode) == "token" and tts._init_sample_rate == 8000 and tts._max_buffer_delay_ms is None
    monkeypatch.setenv("BASELINE_TTS_TOKENS", "0")
    tts = build_tts(Settings.from_env(), choice)
    assert str(tts._text_aggregation_mode) == "sentence" and tts._max_buffer_delay_ms == 0


def test_examples_line_edits_and_no_times(monkeypatch):
    from bot.baseline import EXAMPLES, NO_TIMES

    server = PROMPT.replace("# How you talk\n", "# How you talk\n- Numbers, times and addresses the way people say them. No lists.\n- Length follows the moment: a reaction can be three words.\n")
    p = baseline_prompt(server)
    assert EXAMPLES not in p  # off by default
    monkeypatch.setenv("BASELINE_EXAMPLES", "on")
    with_examples = baseline_prompt(server)
    assert EXAMPLES in with_examples and with_examples.index(EXAMPLES) < with_examples.index("# Facts")
    assert "never digit by digit" in p and "under about 15 words" in p and "Never say the same sentence twice" in p
    assert "Numbers, times and addresses the way people say them" not in p
    none = baseline_prompt(PROMPT, NO_TIMES)
    assert none.rstrip().endswith(NO_TIMES) and "book_slot only after" not in none and "check_availability once" not in none


def test_a_promised_lookup_with_no_tool_is_caught_once():
    from bot.baseline import BaselineCall

    call = BaselineCall.__new__(BaselineCall)
    call.ending, call.promise_nudged, call.tool_since_user = False, False, False
    assert call.promised_without_tool("Got it, let me see what's open for you.")
    assert not call.promised_without_tool("I'll let the owner know, and what's your name?")
    call.tool_since_user = True
    assert not call.promised_without_tool("Let me check that.")
    call.tool_since_user, call.promise_nudged = False, True
    assert not call.promised_without_tool("Let me check that.")


def test_numerals_and_gate_flags(monkeypatch):
    from bot.baseline import backchannel_gate_on, numerals_on, user_params
    from bot.config import Settings

    monkeypatch.delenv("BASELINE_NUMERALS", raising=False)
    monkeypatch.delenv("BASELINE_BACKCHANNEL_GATE", raising=False)
    assert not numerals_on() and not backchannel_gate_on()
    assert user_params(Settings.from_env()).user_turn_strategies is None
    monkeypatch.setenv("BASELINE_BACKCHANNEL_GATE", "on")
    assert user_params(Settings.from_env()).user_turn_strategies is not None


def test_a_stub_reply_leaves_the_context_and_is_finished_once():
    import asyncio

    from pipecat.processors.aggregators.llm_context import LLMContext

    from bot.baseline import STUB_NOTE, BaselineCall

    queued = []

    class Worker:
        async def queue_frame(self, frame):
            queued.append(frame)

    call = BaselineCall.__new__(BaselineCall)
    call.context = LLMContext(messages=[{"role": "assistant", "content": "No worries, bathroom sink it"}])
    call.ending, call.stub_nudged, call.promise_nudged, call.worker = False, False, False, Worker()
    assert call.forget_cut_fragment("No worries, bathroom sink it") and call.context.get_messages() == []
    asyncio.run(call.finish_stub())
    asyncio.run(call.finish_stub())
    assert len(queued) == 1 and queued[0].messages[0]["content"] == STUB_NOTE


def test_in_tap_threshold_and_eager_default(monkeypatch):
    import numpy as np

    from bot.baseline import EAGER_EOT_THRESHOLD, InTap

    assert EAGER_EOT_THRESHOLD == 0.4
    assert InTap({}).voice_rms == 500.0
    monkeypatch.setenv("BASELINE_VOICE_RMS", "800")
    tap = InTap({})
    assert tap.voice_rms == 800.0
    speech = (np.sin(np.arange(160) / 3) * 3000).astype(np.int16).astype(np.float32)
    assert float(np.sqrt(np.mean(speech * speech))) > tap.voice_rms > 0.0


def test_listed_towns_need_no_lookup_and_book_slot_guards_the_area():
    import asyncio

    from bot.baseline import BaselineCall
    from bot.otto_api import CallStart

    server = PROMPT.replace("- problem: what's going on\n", "- problem: what's going on\n- coverage: check_service_area once you have the address\n").replace(
        "- Never say a price, an open time or whether an address is covered unless a tool returned it on this call.",
        "- Never say a price, an open time or whether an address is covered unless a tool returned it on this call.",
    )
    p = baseline_prompt(server)
    assert "- coverage: covered when their town is in the Area served list" in p
    assert "A town in the Area served list (in the Facts) is covered" in p
    assert "their town is in the Area served list." in p

    class Api:
        def __init__(self, status):
            self.status, self.calls = status, []

        async def run_tool(self, path, call_id, args):
            self.calls.append((path, args))
            return {"status": self.status}

    def call_with(status):
        call = BaselineCall.__new__(BaselineCall)
        call.start = CallStart.from_json({"tools": [{"name": "check_service_area", "path": "/tools/check-service-area"}]})
        call.checked_addresses, call.call_id, call.api = [], "c", Api(status)
        return call

    ok = call_with("covered")
    assert asyncio.run(ok.area_guard({"address": "42 Birch Lane, Lakeview IL"})) is None
    assert ok.api.calls == [("/tools/check-service-area", {"address": "42 Birch Lane, Lakeview IL"})]
    assert asyncio.run(ok.area_guard({"address": "42 Birch Lane in Lakeview IL"})) is None and len(ok.api.calls) == 1
    out = call_with("outside")
    refused = asyncio.run(out.area_guard({"address": "9 Elm St, Far Town"}))
    assert refused["ok"] is False and refused["status"] == "area_outside"


def _stream_guard(text, call, seed):
    import random

    from bot.baseline import ReplyGuard

    rnd, g, out, i = random.Random(seed), ReplyGuard(call), "", 0
    while i < len(text):
        n = rnd.randint(1, 6)
        out += g.feed(text[i : i + n])
        i += n
    return out + g.flush()


class _GuardCall:
    class start:
        owner_name = "Dale"

    def __init__(self, callback_said=False, booking_confirmed=False):
        self.callback_said, self.booking_confirmed = callback_said, booking_confirmed


def test_no_all_set_or_booked_until_book_slot_confirmed():
    cases = {
        "Alright, you're all set for today at 2:36, thanks for calling, bye now.": "Alright, the request is in for today at 2:36, thanks for calling, bye now.",
        "Noted. You're set for today at 2:45 PM.": "Noted. The request is in for today at 2:45 PM.",
        "Booked for today at 2:24 PM. Do you have any pets?": "Requested for today at 2:24 PM. Do you have any pets?",
        "It's not booked yet, the owner will call to confirm.": "It's not booked yet, the owner will call to confirm.",
    }
    for text, want in cases.items():
        assert {_stream_guard(text, _GuardCall(), s) for s in range(25)} == {want}
    assert _stream_guard("You're all set for Thursday at 9.", _GuardCall(booking_confirmed=True), 1) == "You're all set for Thursday at 9."


def test_the_callback_is_not_promised_twice():
    said = _GuardCall(callback_said=True)
    assert {_stream_guard("Thanks, Sam, and Dale will give you a quick call to lock it in, bye now.", said, s) for s in range(25)} == {"Thanks, Sam, bye now."}
    assert {_stream_guard("Alright, the owner will call tomorrow morning to confirm. Take care!", said, s) for s in range(25)} == {"Alright, Take care!"}
    first = "Alright, Sam, the owner will call tomorrow morning to confirm. Take care!"
    assert _stream_guard(first, _GuardCall(), 3) == first
    assert _stream_guard("Got it, and what's the address there?", said, 2) == "Got it, and what's the address there?"


def test_a_phone_number_is_never_read_out():
    for text in ("No problem, bathroom sink works. Is 312-555-0132 the best number to reach you?", "Is (312) 555-0132 the best one?", "Is +1 312 555 0132 good?"):
        outs = {_stream_guard(text, _GuardCall(), s) for s in range(25)}
        assert len(outs) == 1 and "555" not in outs.pop()
    assert _stream_guard("It's 42 Birch Lane, today at 3:41 PM.", _GuardCall(), 4) == "It's 42 Birch Lane, today at 3:41 PM."
