from bot.config import DEFAULT_LLM_MODEL, DEFAULT_TELNYX_VOICE, Settings
from bot.providers import pick_llm, pick_tts


def test_default_is_telnyx():
    assert pick_tts(Settings()).key == f"telnyx:{DEFAULT_TELNYX_VOICE}"
    assert pick_llm(Settings()).model == DEFAULT_LLM_MODEL


def test_missing_key_falls_back_with_reason():
    choice = pick_tts(Settings(tts_provider="elevenlabs", tts_voice="v1"))
    assert choice.provider == "telnyx" and "ELEVENLABS_API_KEY" in choice.fallback_reason
    choice = pick_tts(Settings(tts_provider="cartesia", tts_voice="v1"))
    assert choice.provider == "telnyx" and "CARTESIA_API_KEY" in choice.fallback_reason
    llm = pick_llm(Settings(llm_provider="gemini"))
    assert llm.provider == "telnyx" and "GEMINI_API_KEY" in llm.fallback_reason


def test_keys_select_provider():
    assert pick_tts(Settings(tts_provider="elevenlabs", tts_voice="v1", elevenlabs_api_key="k")).key == "elevenlabs:v1"
    assert pick_tts(Settings(tts_provider="cartesia", tts_voice="v2", cartesia_api_key="k")).key == "cartesia:v2:sonic-3.6"
    assert pick_llm(Settings(llm_provider="gemini", llm_model="m", gemini_api_key="k")).model == "m"
    assert pick_tts(Settings(tts_provider="telnyx", tts_voice="Inworld.TTS2.Alex")).voice == "Inworld.TTS2.Alex"


def test_services_construct_for_each_provider():
    from bot.providers import build_llm, build_tts

    s = Settings(telnyx_api_key="k", elevenlabs_api_key="k", cartesia_api_key="k", gemini_api_key="k")
    for p, v in (("telnyx", DEFAULT_TELNYX_VOICE), ("elevenlabs", "v1"), ("cartesia", "v2")):
        assert build_tts(s, pick_tts(Settings(tts_provider=p, tts_voice=v, elevenlabs_api_key="k", cartesia_api_key="k"))) is not None
    assert build_llm(s, pick_llm(s), "prompt") is not None
    assert build_llm(s, pick_llm(Settings(llm_provider="gemini", gemini_api_key="k")), "prompt") is not None


def test_tts_model_selected():
    choice = pick_tts(Settings(tts_provider="elevenlabs", tts_voice="v1", tts_model="eleven_v4_turbo", elevenlabs_api_key="k"))
    assert choice.key == "elevenlabs:v1:eleven_v4_turbo"


def test_auto_uses_the_keys_that_exist():
    from bot.config import DEFAULT_CARTESIA_VOICE

    assert pick_tts(Settings(tts_provider="auto")).provider == "telnyx"
    choice = pick_tts(Settings(tts_provider="auto", cartesia_api_key="k"))
    assert choice.provider == "cartesia" and choice.voice == DEFAULT_CARTESIA_VOICE and choice.model == "sonic-3.6"
    assert pick_tts(Settings(tts_provider="telnyx", cartesia_api_key="k")).provider == "telnyx"


def test_stt_direct_when_deepgram_key():
    from bot.providers import build_stt
    from bot.telnyx_stt import TelnyxSTTService

    assert isinstance(build_stt(Settings(telnyx_api_key="k")), TelnyxSTTService)
    assert not isinstance(build_stt(Settings(deepgram_api_key="k")), TelnyxSTTService)


def test_deepgram_voice_choice():
    from bot.config import Settings
    from bot.providers import pick_tts

    assert pick_tts(Settings(tts_provider="deepgram", deepgram_api_key="k")).provider == "deepgram"
    assert pick_tts(Settings(tts_provider="deepgram")).fallback_reason
