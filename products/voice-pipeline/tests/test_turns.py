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
    assert 500 <= TIGHT.eot_timeout_ms <= 500
    for kind in ("phone", "name"):
        assert endpointing_for(kind) == RELAXED
        assert 700 <= RELAXED.eot_timeout_ms <= 900
    # Voice v3: address, day/time and free-form answers get a force-end of at least 1.2 s.
    for kind in ("address", "time", "free", None):
        assert endpointing_for(kind).eot_timeout_ms >= 1200


from bot.turns import hold_open_s, looks_unfinished, louder_than_echo  # noqa: E402


def test_echo_guard():
    assert louder_than_echo(-30, -20, bot_audio_recent=True)  # caller near the bot's level
    assert not louder_than_echo(-45, -20, bot_audio_recent=True)  # 25 dB under: echo
    assert louder_than_echo(-60, -20, bot_audio_recent=False)


def test_echo_check_on_playout_clock():
    import time

    from bot.state import CallState

    s = CallState()
    now = time.monotonic()
    s.add_playout(now - 0.3, 1.0, -20.0)  # the phone is playing the bot at -20 dBFS
    s.input_peak_db = -44.0  # echo at -24 dB
    assert not s.caller_over_echo()
    s.utterance_peak_db = -22.0  # the caller, near the bot's level...
    s.utterance_loud_s = 0.2  # ...but only a "mhm" long
    assert not s.caller_over_echo()
    s.utterance_loud_s = 0.4
    assert s.caller_over_echo()
    s2 = CallState()
    s2.input_peak_db = -60.0
    assert s2.caller_over_echo()  # no bot audio: nothing to be an echo of


def test_spurt_guard():
    import time

    from bot.state import CallState

    s = CallState()
    s.add_playout(time.monotonic(), 1.0, -20.0)
    assert s.in_spurt_guard()




def test_v4_t2_no_hold_unless_the_words_visibly_continue():
    """T2: release on Flux's final; a hold (at most 400 ms) only on visibly unfinished words."""
    for text, expects in (
        ("Hi, um, my kitchen faucet has got this slow drip.", None),
        ("My name is John.", "name"),
        ("This one's fine.", "address"),
        ("It's 42 Birch Lane in Lakeview.", "address"),
        ("Twelve thirty-four Maple", "address"),
        ("The morning works.", "time"),
        ("Yes.", "yes_no"),
    ):
        assert hold_open_s(text, expects, 0.0, 0.4) == 0.0, text
    for text, expects in (
        ("It's twelve thirty", "address"),
        ("It's on Maple and", "address"),
        ("The morning and", "time"),
        ("My name is", "name"),
        ("five five five, zero one zero", "phone"),
    ):
        assert 0 < hold_open_s(text, expects, 0.0, 0.9) <= 0.4, text
    assert not looks_unfinished("five five five zero one zero zero one nine nine", "phone")


async def test_v4_t2_the_hold_reads_the_eager_words_and_records_its_reason():
    from bot.state import CallState
    from bot.turns import OttoTurnStopStrategy

    state = CallState()
    st = OttoTurnStopStrategy(state, unfinished_hold_s=0.4)
    st._partial = "It's on Maple and"
    created = []
    st.create_task = lambda coro, *a, **k: created.append(coro) or coro.close()
    await st.report_user_turn_stopped()
    assert created and state.hold_reason == "unfinished"
