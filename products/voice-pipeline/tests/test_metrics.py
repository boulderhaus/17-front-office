import json

from bot.metrics import CallMetrics

TURN_KEYS = {
    "turn", "expects", "caller_stop_ms", "ack_start_ms", "llm_first_token_ms", "first_audio_ms",
    "tts_first_byte_ms", "tool_name", "tool_ms", "barge_in_cut_ms", "words_spoken", "chars_spoken",
    "enforcer_rules", "fast_say",
}
CALL_KEYS = {"duration_s", "turns", "tool_calls", "chars_spoken", "stt_seconds", "llm_tokens_in", "llm_tokens_out"}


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


def test_call_line_schema():
    m = CallMetrics(started=0.0)
    m.turn_ended(1.0)
    assert set(m.totals(42.0)) == CALL_KEYS
