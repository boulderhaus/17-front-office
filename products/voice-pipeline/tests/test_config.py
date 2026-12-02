from bot.config import Settings


def test_recommended_defaults(monkeypatch):
    for name in ("TTS_PROVIDER", "LLM_PROVIDER", "LLM_MODEL", "ACK_MODE", "FLUX_EAGER_EOT_THRESHOLD"):
        monkeypatch.delenv(name, raising=False)
    s = Settings.from_env()
    assert s.tts_provider == "auto" and s.llm_provider == "telnyx"
    assert s.ack_mode == "tools_only"
    assert s.flux_eager_eot_threshold == 0.4 and s.flux_eot_timeout_ms == 1200
    # Voice v3: no flat extra wait on a complete-looking turn; the silence fallback on.
    assert s.hold_open_s == 0.0 and s.silence_commit_s == 0.45 and s.llm_temperature == 0.65


def test_eager_off(monkeypatch):
    monkeypatch.setenv("FLUX_EAGER_EOT_THRESHOLD", "off")
    assert Settings.from_env().flux_eager_eot_threshold is None
