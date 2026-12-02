import json

from bot.metrics import CallMetrics

TURN_KEYS = {
    "turn", "expects", "caller_stop_ms", "ack_start_ms", "llm_first_token_ms", "first_audio_ms",
    "tts_first_byte_ms", "tool_name", "tool_ms", "barge_in_cut_ms", "words_spoken", "chars_spoken",
    "enforcer_rules", "fast_say", "audible_gap_ms", "eager_eot_after_speech_ms", "final_eot_after_speech_ms",
    "release_after_speech_ms", "content_overlap", "spec_ready", "hold_reason",
    "model_first_token_after_release_ms", "first_audio_after_release_ms",
    "release_reason", "flux_trigger", "withdrawn", "opener", "opener_after_release_ms",
    "first_clause_after_release_ms", "telnyx_playout_ms", "model_tool_call_after_release_ms", "dead_air",
}
CALL_KEYS = {"duration_s", "turns", "tool_calls", "dead_air_steps", "chars_spoken", "stt_seconds", "llm_tokens_in", "llm_tokens_out", "level_dbfs"}


def test_turn_line_schema_and_timings():
    m = CallMetrics(started=100.0)
    m.turn_ended(101.0, expects="yes_no")
    m.ack(101.3)
    m.first_token(101.5)
    m.reply_audio(101.8)
    m.tool("check_availability", 120)
    m.spoken(9, {"banned_phrase": 1})
    m.close_turn()
    line = m.logged[0]
    assert set(line) == TURN_KEYS
    assert line["caller_stop_ms"] == 1000
    assert line["ack_start_ms"] == 300
    assert line["llm_first_token_ms"] == 500
    assert line["first_audio_ms"] == 800
    assert line["tool_name"] == "check_availability"
    assert line["enforcer_rules"] == {"banned_phrase": 1}
    json.dumps(line)


def test_audible_gap_counts_from_the_real_end_of_speech_to_any_reply_audio():
    m = CallMetrics(started=100.0)
    # Speech ended at 100.5; the STT guessed at 100.8 and decided at 101.0; a hold clip went out at 101.2.
    m.turn_ended(101.1, expects="free", speech_end=100.5, eager_eot=100.8, final_eot=101.0)
    m.audio_out(101.2)
    m.reply_audio(101.6)
    m.overlap(True)
    m.close_turn()
    line = m.logged[0]
    assert line["audible_gap_ms"] == 700
    assert line["eager_eot_after_speech_ms"] == 300
    assert line["final_eot_after_speech_ms"] == 500
    assert line["release_after_speech_ms"] == 600
    assert line["first_audio_ms"] == 500
    assert line["content_overlap"] is True
    # A speech end after the turn ended (noise after the fact) is not the end of this turn's speech.
    m.turn_ended(102.0, speech_end=102.5)
    m.close_turn()
    assert m.logged[1]["audible_gap_ms"] is None


def test_call_line_schema():
    m = CallMetrics(started=0.0)
    m.turn_ended(1.0)
    assert set(m.totals(42.0)) == CALL_KEYS


def test_v4_t9_turn_line_says_whether_a_speculative_reply_was_ready():
    m = CallMetrics(started=100.0)
    m.turn_ended(101.0, speech_end=100.6, eager_eot=100.8, final_eot=100.95, spec_text=100.9, hold_reason=None)
    m.audio_out(101.12)
    m.close_turn()
    line = m.logged[0]
    assert line["spec_ready"] is True and line["model_first_token_after_release_ms"] == -100
    assert line["first_audio_after_release_ms"] == 120 and line["hold_reason"] is None
    m.turn_ended(102.0, speech_end=101.9, hold_reason="unfinished")
    m.model_text(102.4)
    m.close_turn()
    assert m.logged[1]["spec_ready"] is False and m.logged[1]["model_first_token_after_release_ms"] == 400
    assert m.logged[1]["hold_reason"] == "unfinished"


def test_turn_line_has_release_reason_withdrawn_opener_and_telnyx_playout():
    m = CallMetrics(started=100.0)
    m.turn_ended(101.0, expects="free", speech_end=100.9, release_reason="eager", flux_trigger=None)
    m.opener("Oh, okay.", 101.12)
    m.first_clause(101.4)
    assert m.mark_sent(101.12, 0.4)
    assert not m.mark_sent(101.2, 0.1)  # one mark a turn
    m.mark_echo(1, 101.72)
    m.withdrawn()
    m.close_turn()
    line = m.logged[0]
    assert line["release_reason"] == "eager"
    assert line["withdrawn"] is True
    assert line["opener"] == "Oh, okay." and line["opener_after_release_ms"] == 120
    assert line["first_clause_after_release_ms"] == 400
    # echo 600 ms after the write, 400 ms of that was the audio itself
    assert line["telnyx_playout_ms"] == 200
