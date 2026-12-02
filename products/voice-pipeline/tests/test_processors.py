from bot.ambient import room_tone
from bot.processors import ack_allowed, caller_asked_question
from bot.state import CallState
import random


def test_ack_rules():
    s = CallState(last_user_text="my sink is leaking under the cabinet")
    assert not ack_allowed("tools_only", s, True)
    assert not ack_allowed("off", s, True)
    assert ack_allowed("on", s, True)
    assert not ack_allowed("on", s, False)
    for text in ("yes", "Nope.", "When can you come?", "what time do you open"):
        assert not ack_allowed("on", CallState(last_user_text=text), True), text
    assert not ack_allowed("on", CallState(last_user_text="it's flooding", emergency_active=True), True)


def test_question_detection():
    assert caller_asked_question("Can you come today")
    assert caller_asked_question("tomorrow?")
    assert not caller_asked_question("the sink is leaking")


def test_room_tone_is_faint():
    tone = room_tone(8000, -52.0, [0.0], random.Random(1))
    peak = max(abs(s) for s in tone)
    assert 0 < peak < 400
