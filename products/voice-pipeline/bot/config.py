"""Settings from the environment. Secrets are read here and never logged."""

from __future__ import annotations

import os
from dataclasses import dataclass, field

DEFAULT_LLM_MODEL = "zai-org/GLM-5.3-Flash"
DEFAULT_TELNYX_VOICE = "Inworld.TTS2.Loretta"
# Cartesia "Skylar - Friendly Guide" (American, warm, customer care), on sonic-3.6.
DEFAULT_CARTESIA_VOICE = "db6b0ed5-d5d3-463d-ae85-518a07d3c2b4"
DEFAULT_CARTESIA_MODEL = "sonic-3.6"
TELNYX_AI_BASE = "https://api.telnyx.com/v2/ai"


def _env(name: str, default: str = "") -> str:
    return (os.getenv(name) or default).strip()


def _float(name: str, default: float) -> float:
    try:
        return float(_env(name) or default)
    except ValueError:
        return default


def _flag(name: str) -> bool:
    return _env(name).lower() in ("1", "true", "on", "yes")


def _choice(name: str, allowed: tuple[str, ...], default: str) -> str:
    value = _env(name, default).lower()
    return value if value in allowed else default


@dataclass(frozen=True)
class Settings:
    pipeline_token: str = ""
    otto_api_base: str = "https://callotto.co"  # "fake" selects the in-process fake server
    telnyx_api_key: str = ""
    telnyx_api_base: str = "https://api.telnyx.com/v2"
    voice_public_host: str = ""
    tts_provider: str = "auto"  # auto: Cartesia when CARTESIA_API_KEY is set, else Telnyx
    tts_voice: str = ""
    tts_model: str = ""
    llm_provider: str = "telnyx"
    llm_model: str = ""
    elevenlabs_api_key: str = ""
    cartesia_api_key: str = ""
    deepgram_api_key: str = ""
    gemini_api_key: str = ""
    # log: record hang-ups instead of calling Telnyx (local harness only).
    hangup_mode: str = "telnyx"
    ack_cache_dir: str = "/tmp/otto-acks"
    ack_delay_s: float = 0.25
    silence_reprompt_s: float = 6.0
    flux_eot_threshold: float = 0.7
    flux_eot_timeout_ms: int = 600
    # Speculative replies on Flux's early end-of-turn signal; "off" disables.
    flux_eager_eot_threshold: float | None = 0.4
    # Experiments (contract A4, A6): all off by default except "one sec" on tools.
    ack_mode: str = "tools_only"  # off | tools_only | on
    ambient: str = "off"  # off | room
    ambient_level_db: float = -52.0
    comma_trim: bool = False
    tts_stability: float | None = None
    stall_timeout_s: float = 4.0
    # Voice this long over the bot cuts it off even before Flux has words (0 = off).
    vad_barge_in_s: float = 0.2
    # ...and must still be voiced this much later (a cough or clunk is over by then).
    barge_confirm_s: float = 0.15
    # Extra end-of-turn wait when the server expects a name, number, address, time
    # or free answer; longer when the transcript so far looks unfinished.
    hold_open_s: float = 0.35
    hold_open_unfinished_s: float = 0.9
    extra: dict = field(default_factory=dict)

    @property
    def fake_server(self) -> bool:
        return self.otto_api_base == "fake"

    @classmethod
    def from_env(cls) -> "Settings":
        eager = _env("FLUX_EAGER_EOT_THRESHOLD", "0.4").lower()
        return cls(
            pipeline_token=_env("PIPELINE_TOKEN"),
            otto_api_base=_env("OTTO_API_BASE", "https://callotto.co").rstrip("/"),
            telnyx_api_key=_env("TELNYX_API_KEY"),
            telnyx_api_base=_env("TELNYX_API_BASE", "https://api.telnyx.com/v2").rstrip("/"),
            voice_public_host=_env("VOICE_PUBLIC_HOST"),
            tts_provider=_env("TTS_PROVIDER", "auto").lower(),
            tts_voice=_env("TTS_VOICE"),
            tts_model=_env("TTS_MODEL"),
            llm_provider=_env("LLM_PROVIDER", "telnyx").lower(),
            llm_model=_env("LLM_MODEL"),
            elevenlabs_api_key=_env("ELEVENLABS_API_KEY"),
            cartesia_api_key=_env("CARTESIA_API_KEY"),
            deepgram_api_key=_env("DEEPGRAM_API_KEY"),
            gemini_api_key=_env("GEMINI_API_KEY"),
            hangup_mode=_env("HANGUP_MODE", "telnyx").lower(),
            ack_cache_dir=_env("ACK_CACHE_DIR", "/tmp/otto-acks"),
            ack_delay_s=_float("ACK_DELAY_S", 0.25),
            silence_reprompt_s=_float("SILENCE_REPROMPT_S", 6.0),
            flux_eot_threshold=_float("FLUX_EOT_THRESHOLD", 0.7),
            flux_eot_timeout_ms=int(_float("FLUX_EOT_TIMEOUT_MS", 600)),
            flux_eager_eot_threshold=None if eager in ("", "off", "0", "none") else float(eager),
            ack_mode=_choice("ACK_MODE", ("off", "tools_only", "on"), "tools_only"),
            ambient=_choice("AMBIENT", ("off", "room"), "off"),
            ambient_level_db=_float("AMBIENT_LEVEL_DB", -52.0),
            comma_trim=_flag("COMMA_TRIM"),
            tts_stability=float(_env("TTS_STABILITY")) if _env("TTS_STABILITY") else None,
            stall_timeout_s=_float("STALL_TIMEOUT_S", 4.0),
            vad_barge_in_s=_float("VAD_BARGE_IN_S", 0.2),
            barge_confirm_s=_float("BARGE_CONFIRM_S", 0.15),
            hold_open_s=_float("HOLD_OPEN_S", 0.35),
            hold_open_unfinished_s=_float("HOLD_OPEN_UNFINISHED_S", 0.9),
        )
