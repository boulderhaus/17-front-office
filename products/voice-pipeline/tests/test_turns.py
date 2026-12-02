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


async def test_hold_uses_the_eager_words_when_the_final_has_not_arrived():
    """The stop is decided on the eager transcript; a long opening statement still gets its beat."""
    from bot.state import CallState
    from bot.turns import OttoTurnStopStrategy

    st = OttoTurnStopStrategy(CallState())
    st._partial = "Hi, um, my kitchen faucet has got this slow drip."
    created = []
    st.create_task = lambda coro, *a, **k: created.append(coro) or coro.close()
    await st.report_user_turn_stopped()
    assert created  # a hold task, not an immediate stop


async def test_review_d5_the_hold_uses_what_was_asked_when_the_caller_began():
    """The server's answer to the caller's words can land before the turn ends and name the next goal's kind."""
    from bot.state import CallState
    from bot.turns import OttoTurnStopStrategy

    state = CallState(expects="name")
    st = OttoTurnStopStrategy(state)
    st._turn_expects = "name"
    st._partial = "My name is John."
    state.expects = "address"  # the server moved on
    created = []
    st.create_task = lambda coro, *a, **k: created.append(coro) or coro.close()
    await st.report_user_turn_stopped()
    assert created  # held for the name, not judged as an address
