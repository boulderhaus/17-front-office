from bot.endpointing import RELAXED, TIGHT, endpointing_for
from bot.turns import is_real_speech


def test_barge_in_needs_two_real_words():
    assert not is_real_speech("mhm")
    assert not is_real_speech("yeah okay")
    assert not is_real_speech("wait")
    assert is_real_speech("wait sorry")
    assert is_real_speech("no that's the upstairs one")


def test_endpointing_by_expects():
    assert endpointing_for("yes_no") == TIGHT
    assert TIGHT.eot_timeout_ms <= 400
    for kind in ("address", "phone", "time", "name"):
        assert endpointing_for(kind) == RELAXED
        assert 700 <= RELAXED.eot_timeout_ms <= 900
    assert endpointing_for(None).eot_timeout_ms > TIGHT.eot_timeout_ms
