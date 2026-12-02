from bot.config import Settings
from bot.otto_api import UtteranceAnswer
from bot.pipeline import CallSession


def session() -> CallSession:
    return CallSession(settings=Settings(), api=None, control=None, call_id="v3:c", from_number="unknown", to_number="+15550100222")  # type: ignore[arg-type]


async def test_emergency_once_per_level_and_escalates():
    s = session()
    await s.act_on(UtteranceAnswer(emergency_severity="urgent", emergency_instruction="shut the main valve"))
    assert s.state.emergency_level == "urgent" and s.state.emergency_reply_exempt
    s.state.emergency_reply_exempt = False
    await s.act_on(UtteranceAnswer(emergency_severity="urgent", emergency_instruction="again"))
    assert not s.state.emergency_reply_exempt
    await s.act_on(UtteranceAnswer(emergency_severity="life_safety", emergency_instruction="get out, call 911"))
    assert s.state.emergency_level == "life_safety" and s.state.emergency_reply_exempt


async def test_expects_recorded():
    s = session()
    await s.act_on(UtteranceAnswer(next_question='next, ask the caller: "Address?"', expects="address"))
    assert s.state.expects == "address"


async def test_one_sec_recorded_before_tool_call():
    s = session()
    s.state.model_text_raw = "One sec, let me check."
    s.before_tool()
    s.transcript.add_tool_call("tc", "check_availability", "{}")
    s.transcript.add_tool_result("tc", "{}")
    s._utterances.put_nowait = lambda item: None  # no server in this test
    await s.on_assistant_line("One sec, let me check. Tomorrow eight to ten works.", False)
    roles = [(m["role"], m.get("content")) for m in s.transcript.messages]
    assert roles[0] == ("assistant", "One sec, let me check.")
    assert roles[1][0] == "assistant" and roles[2][0] == "tool"
    assert roles[3] == ("assistant", "Tomorrow eight to ten works.")


async def test_409_stops_utterance_posts():
    s = session()
    await s.act_on(UtteranceAnswer(not_ours=True))
    assert s._utterances_stopped


async def test_capture_stopped_wraps_up(monkeypatch):
    s = session()
    ended = {}

    async def fake_end(reason, line):
        ended["reason"], ended["line"] = reason, line

    monkeypatch.setattr(s, "end_call", fake_end)
    await s.act_on(UtteranceAnswer(capture_stopped=True))
    import asyncio

    await asyncio.sleep(0)
    assert ended["reason"] == "capture_stopped" and "call you back" in ended["line"]


def test_reprompt_asks_the_pending_question_when_we_asked_nothing():
    s = session()
    s.state.pending_next_question = 'next, ask the caller: "What kind of pet do you have?"'
    s.state.last_turn_asked = False
    assert s.reprompt_line() == "What kind of pet do you have?"
    assert s.reprompt_line() == "You still there?"


def test_reprompt_words_an_open_goal_from_the_bank():
    from bot.goals import BANK

    s = session()
    s.goals.update({"goal": {"id": "address", "about": "the address", "why": "x", "expects": "address"}, "open_goals": ["address"]})
    s.state.last_turn_asked = False
    assert s.reprompt_line() in BANK["address"]


def test_reprompt_still_there_after_a_question():
    s = session()
    s.state.pending_next_question = 'next, ask the caller: "What kind of pet do you have?"'
    s.state.last_turn_asked = True
    assert s.reprompt_line() == "You still there?"


async def test_server_next_question_is_remembered_as_a_hint_never_a_note():
    s = session()
    await s.steer({"next_question": 'next, ask the caller: "Is the gate locked?"'}, "yes_no")
    assert s.state.pending_next_question.endswith('"Is the gate locked?"')
    assert s.goals.hint == "Is the gate locked?" and s.state.expects == "yes_no"


async def test_goals_replace_the_hint_and_set_expects():
    s = session()
    await s.steer({"goal": {"id": "address", "about": "the address", "why": "so Dale knows where", "expects": "address"}, "open_goals": ["address", "times"], "known": {"name": "Sam"}}, None)
    assert s.goals.next_id == "address" and s.goals.known == {"name": "Sam"} and s.state.expects == "address"
    note = s.state_note_text()
    assert "the address" in note and "so Dale knows where" in note and "name: Sam" in note and "Is the gate" not in note
