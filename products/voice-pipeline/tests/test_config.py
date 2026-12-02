from bot.config import Settings


def test_recommended_defaults(monkeypatch):
    for name in ("TTS_PROVIDER", "LLM_PROVIDER", "LLM_MODEL", "ACK_MODE", "FLUX_EAGER_EOT_THRESHOLD"):
        monkeypatch.delenv(name, raising=False)
    s = Settings.from_env()
    assert s.tts_provider == "auto" and s.llm_provider == "telnyx"
    assert s.ack_mode == "tools_only"
    assert s.flux_eager_eot_threshold == 0.4 and s.flux_eot_timeout_ms == 600


def test_eager_off(monkeypatch):
    monkeypatch.setenv("FLUX_EAGER_EOT_THRESHOLD", "off")
    assert Settings.from_env().flux_eager_eot_threshold is None
