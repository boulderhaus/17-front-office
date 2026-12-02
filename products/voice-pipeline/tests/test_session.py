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
