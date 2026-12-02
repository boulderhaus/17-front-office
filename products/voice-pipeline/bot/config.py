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


def _opt_float(name: str, default: float | None) -> float | None:
    raw = _env(name)
    if raw.lower() in ("off", "none", "default"):
        return None
    try:
        return float(raw) if raw else default
    except ValueError:
        return default


def _flag(name: str) -> bool:
    return _env(name).lower() in ("1", "true", "on", "yes")


def _on(name: str) -> bool:
    """A switch that is on unless set to 0/off/false/no."""
    return _env(name, "on").lower() not in ("0", "off", "false", "no")


def _choice(name: str, allowed: tuple[str, ...], default: str) -> str:
    value = _env(name, default).lower()
    return value if value in allowed else default


# Cartesia's documented range for generation_config.speed.
SPEED_RANGE = (0.6, 1.5)
# Cartesia's emotion list (sonic-3 docs); anything else is ignored, never sent.
CARTESIA_EMOTIONS = frozenset(
    "neutral happy excited enthusiastic elated euphoric triumphant amazed surprised flirtatious curious content "
    "peaceful serene calm grateful affectionate trust sympathetic anticipation mysterious angry mad outraged "
    "frustrated agitated threatened disgusted contempt envious sarcastic ironic sad dejected melancholic "
    "disappointed hurt guilty bored tired rejected nostalgic wistful apologetic hesitant insecure confused "
    "resigned anxious panicked alarmed scared proud confident distant skeptical contemplative determined".split()
)


def _speed(value: str) -> float | None:
    try:
        v = float(value)
    except ValueError:
        return None
    return min(SPEED_RANGE[1], max(SPEED_RANGE[0], v))


def _emotion(value: str) -> str | None:
    v = value.strip().lower()
    return v if v in CARTESIA_EMOTIONS else None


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
    flux_eot_timeout_ms: int = 1200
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
    hold_open_s: float = 0.0
    hold_open_unfinished_s: float = 0.4
    # Silence fallback (voice v3, step A): end the turn after this much real silence
    # (after a yes/no question; longer for a name, longest for a free statement,
    # address or time: turns.silence_commit_for) when the transcript reads complete
    # and Flux hasn't decided. 0 = off.
    silence_commit_s: float = 0.45
    # Sampling for the spoken model (None = the provider's default).
    llm_temperature: float | None = 0.75
    llm_top_p: float | None = None
    llm_frequency_penalty: float | None = None
    llm_presence_penalty: float | None = None
    # Open the model's connection during the greeting.
    llm_warmup: bool = True
    # GLM's reasoning_effort: "none" (no thinking before it speaks) or "low", "medium", "high".
    llm_reasoning: str = "none"
    # Fast path: speak a tool result's server-written say line at once (no second model pass).
    fast_say: bool = True
    # "One sec" only when a lookup is still running this long after it started.
    hold_delay_s: float = 0.3
    # Cartesia sonic-3 generation_config (unset = the voice's defaults) and the
    # per-utterance emotion tags (PROSODY=on).
    tts_speed: float | None = None
    tts_emotion: str | None = None
    prosody: bool = False
    # Voice v5: release the reply at Flux's eager end of turn when the words look
    # finished, and withdraw it if the caller goes on within WITHDRAW_WINDOW_S of
    # the reply's first audio.
    eager_release: bool = True
    withdraw_window_s: float = 0.7
    # A short pre-rendered opener ("Oh, okay.") when no reply audio is ready
    # OPENER_WAIT_S after release.
    openers: bool = True
    opener_wait_s: float = 0.25
    # Telnyx mark frames: playout confirmation per reply and the stream round trip.
    playout_marks: bool = True
    # Output packet size to Telnyx (Telnyx takes 20 ms and up; Pipecat's default is 40).
    out_chunk_ms: int = 20
    # The model's first words go to the voice this long after its first token when no
    # clause boundary has come yet (0 = wait for the clause).
    first_piece_wait_s: float = 0.2
    # Voice v6. The greeting plays straight to Telnyx from a cached render at stream start.
    early_greeting: bool = True
    # A "still with you" clip when the model's first words aren't out this long after the opener ends.
    still_after_opener_s: float = 0.0  # off: the "still with you" clip was an island on every slow turn (gate)
    # Wait this long for the server's lookups on a line that gives an address (G2).
    lookup_wait_s: float = 1.5
    # G6: a dual-channel Telnyx recording of our leg, only for these shops (recording consent).
    # Voice v7: open the recognizer's socket at stream start.
    stt_preconnect: bool = True
    # Voice v8: build the Telnyx backup voice beside the chosen one (off: never connected).
    tts_backup: bool = False
    # Voice v8: log the exact text, continue flag and timing sent to Cartesia (diagnostics).
    cartesia_trace: bool = False
    lab_record: bool = False
    lab_record_tenant_ids: tuple = ()
    extra: dict = field(default_factory=dict)

    @property
    def fake_server(self) -> bool:
        return self.otto_api_base == "fake"

    @classmethod
    def from_env(cls) -> "Settings":
        # FLUX_EAGER_THRESHOLD is the short name (voice v6); FLUX_EAGER_EOT_THRESHOLD still works.
        eager = (_env("FLUX_EAGER_THRESHOLD") or _env("FLUX_EAGER_EOT_THRESHOLD", "0.4")).lower()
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
            flux_eot_timeout_ms=int(_float("FLUX_EOT_TIMEOUT_MS", 1200)),
            flux_eager_eot_threshold=None if eager in ("", "off", "0", "none") else float(eager),
            ack_mode=_choice("ACK_MODE", ("off", "tools_only", "on"), "tools_only"),
            ambient=_choice("AMBIENT", ("off", "room"), "off"),
            ambient_level_db=_float("AMBIENT_LEVEL_DB", -52.0),
            comma_trim=_flag("COMMA_TRIM"),
            tts_stability=float(_env("TTS_STABILITY")) if _env("TTS_STABILITY") else None,
            stall_timeout_s=_float("STALL_TIMEOUT_S", 4.0),
            vad_barge_in_s=_float("VAD_BARGE_IN_S", 0.2),
            barge_confirm_s=_float("BARGE_CONFIRM_S", 0.15),
            hold_open_s=_float("HOLD_OPEN_S", 0.0),
            hold_open_unfinished_s=_float("HOLD_OPEN_UNFINISHED_S", 0.4),
            silence_commit_s=_float("SILENCE_COMMIT_S", 0.45),
            llm_temperature=_opt_float("LLM_TEMPERATURE", 0.75),
            llm_top_p=_opt_float("LLM_TOP_P", None),
            llm_frequency_penalty=_opt_float("LLM_FREQUENCY_PENALTY", None),
            llm_presence_penalty=_opt_float("LLM_PRESENCE_PENALTY", None),
            llm_reasoning=_choice("LLM_REASONING", ("none", "low", "medium", "high"), "none"),
            llm_warmup=_env("LLM_WARMUP", "on").lower() not in ("0", "off", "false", "no"),
            fast_say=_env("FAST_SAY", "on").lower() not in ("0", "off", "false", "no"),
            hold_delay_s=_float("HOLD_DELAY_S", 0.3),
            tts_speed=_speed(_env("TTS_SPEED")),
            tts_emotion=_emotion(_env("TTS_EMOTION")),
            prosody=_flag("PROSODY"),
            eager_release=_on("EAGER_RELEASE"),
            withdraw_window_s=_float("WITHDRAW_WINDOW_S", 0.7),
            openers=_on("OPENERS"),
            opener_wait_s=_float("OPENER_WAIT_S", 0.25),
            playout_marks=_on("PLAYOUT_MARKS"),
            out_chunk_ms=max(20, min(100, int(_float("OUT_CHUNK_MS", 20)) // 10 * 10)),
            first_piece_wait_s=max(0.0, _float("FIRST_PIECE_WAIT_MS", 200) / 1000),
            early_greeting=_on("EARLY_GREETING"),
            still_after_opener_s=_float("STILL_AFTER_OPENER_S", 0.0),
            lookup_wait_s=_float("LOOKUP_WAIT_S", 1.5),
            stt_preconnect=_on("STT_PRECONNECT"),
            tts_backup=_flag("TTS_BACKUP"),
            cartesia_trace=_flag("CARTESIA_TRACE"),
            lab_record=_flag("LAB_RECORD"),
            lab_record_tenant_ids=tuple(t.strip() for t in _env("LAB_RECORD_TENANT_IDS").split(",") if t.strip()),
        )
