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


from bot.turns import hold_open_s, looks_unfinished, louder_than_echo  # noqa: E402


def test_echo_guard():
    assert louder_than_echo(-30, -20, bot_audio_recent=True)  # caller near the bot's level
    assert not louder_than_echo(-45, -20, bot_audio_recent=True)  # 25 dB under: echo
    assert louder_than_echo(-60, -20, bot_audio_recent=False)


def test_unfinished_transcripts():
    assert looks_unfinished("It's twelve thirty", "address")
    assert looks_unfinished("Twelve thirty-four Maple", "address")
    assert not looks_unfinished("Twelve thirty-four Maple Street", "address")
    assert looks_unfinished("five five five, zero one zero", "phone")
    assert not looks_unfinished("five five five zero one zero zero one nine nine", "phone")
    assert looks_unfinished("The morning and", "time")
    assert not looks_unfinished("The morning works.", "time")


def test_hold_open_only_for_pieces():
    assert hold_open_s("Yes.", "yes_no", 0.35, 0.9) == 0
    assert hold_open_s("Yes.", None, 0.35, 0.9) == 0
    assert hold_open_s("The morning works.", "time", 0.35, 0.9) == 0.35
    assert hold_open_s("It's on Maple and", "address", 0.35, 0.9) == 0.9
