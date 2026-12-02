"""Speech, model and voice services chosen by env, so voices and models can be
A/B tested without code changes:

    TTS_PROVIDER=telnyx|elevenlabs|cartesia   TTS_VOICE=<provider voice id>
    LLM_PROVIDER=telnyx|gemini                LLM_MODEL=<model id>

A provider whose key is missing falls back to the Telnyx default, with a log
line that says so. The choice is decided once, in pick_*(), which is pure and
unit-tested; build_*() only constructs services.
"""

from __future__ import annotations

from dataclasses import dataclass

import httpx
from loguru import logger

from .acks import Renderer
from .config import (
    DEFAULT_CARTESIA_MODEL,
    DEFAULT_CARTESIA_VOICE,
    DEFAULT_LLM_MODEL,
    DEFAULT_TELNYX_VOICE,
    TELNYX_AI_BASE,
    Settings,
)

TTS_SAMPLE_RATE = 16000
DEFAULT_DEEPGRAM_VOICE = "aura-2-thalia-en"
ELEVENLABS_DEFAULT_MODEL = "eleven_v4_turbo"


def is_dialogue_model(model: str) -> bool:
    """Eleven v3/v4 (and the default, eleven_v4_turbo) need the Text-to-Dialogue endpoint."""
    return not model or model.startswith(("eleven_v3", "eleven_v4"))


@dataclass(frozen=True)
class TTSChoice:
    provider: str
    voice: str
    fallback_reason: str | None = None

    model: str = ""

    @property
    def key(self) -> str:
        return f"{self.provider}:{self.voice}" + (f":{self.model}" if self.model else "")


@dataclass(frozen=True)
class LLMChoice:
    provider: str
    model: str
    fallback_reason: str | None = None


def pick_tts(s: Settings) -> TTSChoice:
    want = s.tts_provider or "auto"
    if want == "auto":
        # Start with whatever keys exist: Cartesia if its key is set, else Telnyx.
        if s.cartesia_api_key:
            return TTSChoice("cartesia", s.tts_voice or DEFAULT_CARTESIA_VOICE, model=s.tts_model or DEFAULT_CARTESIA_MODEL)
        return TTSChoice("telnyx", s.tts_voice or DEFAULT_TELNYX_VOICE)
    if want == "elevenlabs":
        if s.elevenlabs_api_key and s.tts_voice:
            return TTSChoice("elevenlabs", s.tts_voice, model=s.tts_model)
        reason = "ELEVENLABS_API_KEY missing" if not s.elevenlabs_api_key else "TTS_VOICE missing"
        return TTSChoice("telnyx", DEFAULT_TELNYX_VOICE, f"elevenlabs requested but {reason}")
    if want == "cartesia":
        if s.cartesia_api_key:
            return TTSChoice("cartesia", s.tts_voice or DEFAULT_CARTESIA_VOICE, model=s.tts_model or DEFAULT_CARTESIA_MODEL)
        reason = "CARTESIA_API_KEY missing"
        return TTSChoice("telnyx", DEFAULT_TELNYX_VOICE, f"cartesia requested but {reason}")
    if want == "deepgram":
        # Aura through the Deepgram key the speech recognition already uses.
        if s.deepgram_api_key:
            return TTSChoice("deepgram", s.tts_voice or DEFAULT_DEEPGRAM_VOICE)
        return TTSChoice("telnyx", DEFAULT_TELNYX_VOICE, "deepgram requested but DEEPGRAM_API_KEY missing")
    if want != "telnyx":
        return TTSChoice("telnyx", DEFAULT_TELNYX_VOICE, f"unknown TTS_PROVIDER {want!r}")
    return TTSChoice("telnyx", s.tts_voice or DEFAULT_TELNYX_VOICE)


def pick_llm(s: Settings) -> LLMChoice:
    want = s.llm_provider or "telnyx"
    if want == "gemini":
        if s.gemini_api_key:
            return LLMChoice("gemini", s.llm_model or "gemini-3.6-flash")
        return LLMChoice("telnyx", DEFAULT_LLM_MODEL, "gemini requested but GEMINI_API_KEY missing")
    if want != "telnyx":
        return LLMChoice("telnyx", DEFAULT_LLM_MODEL, f"unknown LLM_PROVIDER {want!r}")
    return LLMChoice("telnyx", s.llm_model or DEFAULT_LLM_MODEL)


def backup_tts(s: Settings, primary: TTSChoice) -> TTSChoice:
    """The voice a call falls back to when its own dies: Telnyx, the same voice
    if Telnyx is already the primary (a fresh connection), else the default."""
    if primary.provider == "telnyx":
        return TTSChoice("telnyx", primary.voice)
    return TTSChoice("telnyx", DEFAULT_TELNYX_VOICE)


def log_choices(tts: TTSChoice, llm: LLMChoice) -> None:
    if tts.fallback_reason:
        logger.warning(f"TTS fallback to telnyx voice: {tts.fallback_reason}")
    if llm.fallback_reason:
        logger.warning(f"LLM fallback to telnyx model: {llm.fallback_reason}")
    logger.info(f"voice={tts.key} llm={llm.provider}:{llm.model}")


def build_stt(s: Settings):
    if s.deepgram_api_key:
        from pipecat.services.deepgram.flux.stt import DeepgramFluxSTTService

        logger.info("stt=deepgram flux (direct)")
        return DeepgramFluxSTTService(
            api_key=s.deepgram_api_key,
            settings=DeepgramFluxSTTService.Settings(
                eot_threshold=s.flux_eot_threshold,
                eot_timeout_ms=s.flux_eot_timeout_ms,
                eager_eot_threshold=s.flux_eager_eot_threshold,
                # Digits for spoken numbers ("forty two Birch Lane" -> "42 Birch Lane"): addresses read as streets.
                numerals=True,
            ),
            enable_eager_end_of_turn=s.flux_eager_eot_threshold is not None,
        )
    from .telnyx_stt import TelnyxSTTService

    logger.info("stt=deepgram flux via telnyx")
    return TelnyxSTTService(
        api_key=s.telnyx_api_key,
        eot_threshold=s.flux_eot_threshold,
        eot_timeout_ms=s.flux_eot_timeout_ms,
        eager_eot_threshold=s.flux_eager_eot_threshold,
    )


def build_llm(s: Settings, choice: LLMChoice, system_prompt: str):
    if choice.provider == "gemini":
        from pipecat.services.google.llm import GoogleLLMService, GoogleThinkingConfig

        thinking = (
            GoogleThinkingConfig(thinking_level="minimal") if choice.model.startswith("gemini-3") else GoogleThinkingConfig(thinking_budget=0)
        )
        return GoogleLLMService(
            api_key=s.gemini_api_key,
            settings=GoogleLLMService.Settings(
                model=choice.model, system_instruction=system_prompt, max_tokens=200, thinking=thinking, **sampling(s)
            ),
        )
    from pipecat.services.openai.llm import OpenAILLMService

    return OpenAILLMService(
        api_key=s.telnyx_api_key,
        base_url=TELNYX_AI_BASE,
        settings=OpenAILLMService.Settings(
            model=choice.model,
            system_instruction=system_prompt,
            max_tokens=200,
            **sampling(s),
            # "low" still streams thinking before the first word (gate, Dec 2); "none" skips it (LLM_REASONING).
            extra={"reasoning_effort": s.llm_reasoning},
        ),
    )


def sampling(s: Settings) -> dict:
    """LLM_TEMPERATURE / LLM_TOP_P / LLM_FREQUENCY_PENALTY / LLM_PRESENCE_PENALTY:
    only the ones that are set are sent (both services' settings take all four)."""
    out = {
        "temperature": s.llm_temperature,
        "top_p": s.llm_top_p,
        "frequency_penalty": s.llm_frequency_penalty,
        "presence_penalty": s.llm_presence_penalty,
    }
    return {k: v for k, v in out.items() if v is not None}


async def warm_llm(s: Settings, llm, system_prompt: str, tools_schema=None) -> None:
    """One tiny request on the call's own model client while the greeting plays:
    the connection (TLS, HTTP/2) is open and the prompt prefix is warm for turn one.
    With the call's tools, so the warmed prefix is the real requests' (the tools are
    rendered into the prompt ahead of the conversation)."""
    if not s.llm_warmup or llm is None:
        return
    client = getattr(llm, "_client", None)
    if client is None:
        return
    model = getattr(getattr(llm, "_settings", None), "model", None)
    if hasattr(client, "aio"):  # google-genai
        from google.genai import types

        await client.aio.models.generate_content(
            model=model,
            contents=[types.Content(role="user", parts=[types.Part(text="Hi.")])],
            config=types.GenerateContentConfig(system_instruction=system_prompt, max_output_tokens=1, thinking_config=types.ThinkingConfig(thinking_budget=0) if model and model.startswith("gemini-2") else None),
        )
    elif hasattr(client, "chat"):  # OpenAI-compatible (Telnyx inference)
        tools = None
        if tools_schema is not None:
            try:
                tools = llm.get_llm_adapter().to_provider_tools_format(tools_schema) or None
            except Exception:  # noqa: BLE001 - warm without them
                tools = None
        extra = dict(getattr(getattr(llm, "_settings", None), "extra", None) or {})
        await client.chat.completions.create(
            model=model,
            messages=[{"role": "system", "content": system_prompt}, {"role": "user", "content": "Hi."}],
            max_tokens=1,
            **({"tools": tools} if tools else {}),
            **extra,
        )
    logger.info("llm warm-up done")


def build_tts(s: Settings, choice: TTSChoice):
    if choice.provider == "elevenlabs" and is_dialogue_model(s.tts_model):
        # Eleven v3/v4 are served only by the Text-to-Dialogue endpoint.
        from pipecat.services.elevenlabs.dialogue.tts import ElevenLabsDialogueTTSService

        return ElevenLabsDialogueTTSService(
            api_key=s.elevenlabs_api_key,
            sample_rate=TTS_SAMPLE_RATE,
            settings=ElevenLabsDialogueTTSService.Settings(
                voice=choice.voice,
                model=s.tts_model or ELEVENLABS_DEFAULT_MODEL,
                **({"stability": s.tts_stability} if s.tts_stability is not None else {}),
            ),
        )
    if choice.provider == "elevenlabs":
        from pipecat.services.elevenlabs.tts import ElevenLabsTTSService

        return ElevenLabsTTSService(
            api_key=s.elevenlabs_api_key,
            sample_rate=TTS_SAMPLE_RATE,
            settings=ElevenLabsTTSService.Settings(
                voice=choice.voice,
                **({"model": s.tts_model} if s.tts_model else {}),
                **({"stability": s.tts_stability} if s.tts_stability is not None else {}),
            ),
        )
    if choice.provider == "deepgram":
        # Aura over its websocket with early flushes on a budget (deepgram_tts.py).
        from .deepgram_tts import FlushingDeepgramTTSService

        return FlushingDeepgramTTSService(
            api_key=s.deepgram_api_key, sample_rate=TTS_SAMPLE_RATE, settings=FlushingDeepgramTTSService.Settings(voice=choice.voice)
        )
    if choice.provider == "cartesia":
        from pipecat.services.cartesia.tts import CartesiaTTSService, GenerationConfig

        gen = generation_config(s)
        svc = CartesiaTTSService(
            api_key=s.cartesia_api_key,
            sample_rate=TTS_SAMPLE_RATE,
            settings=CartesiaTTSService.Settings(
                voice=choice.voice,
                model=choice.model or DEFAULT_CARTESIA_MODEL,
                **({"generation_config": GenerationConfig(**gen)} if gen else {}),
            ),
        )
        if s.cartesia_trace:
            trace_cartesia(svc)
        return svc
    from .telnyx_tts import TelnyxTTSService

    return TelnyxTTSService(api_key=s.telnyx_api_key, voice=choice.voice, sample_rate=TTS_SAMPLE_RATE)


def generation_config(s: Settings) -> dict:
    """Cartesia sonic-3 generation_config from TTS_SPEED / TTS_EMOTION; empty when
    neither is set, so the request is exactly today's."""
    gen: dict = {}
    if s.tts_speed is not None:
        gen["speed"] = s.tts_speed
    if s.tts_emotion:
        gen["emotion"] = s.tts_emotion
    return gen


def clip_key(s: Settings, choice: TTSChoice) -> str:
    """One clip cache per voice and per voice setting (a faster voice gets its own clips)."""
    gen = generation_config(s)
    return choice.key + ("|" + ",".join(f"{k}={v}" for k, v in sorted(gen.items())) if gen else "")


def ack_renderer(s: Settings, choice: TTSChoice) -> Renderer | None:
    """Renders a short line in the call's voice, at TTS_SAMPLE_RATE, downsampled to 8 kHz."""
    from pipecat.audio.utils import create_file_resampler

    resampler = create_file_resampler()

    async def to_8k(pcm: bytes) -> bytes:
        return await resampler.resample(pcm, TTS_SAMPLE_RATE, 8000)

    if choice.provider == "elevenlabs":

        async def render(text: str) -> bytes:
            async with httpx.AsyncClient(timeout=15) as client:
                if is_dialogue_model(s.tts_model):
                    res = await client.post(
                        "https://api.elevenlabs.io/v1/text-to-dialogue",
                        params={"output_format": f"pcm_{TTS_SAMPLE_RATE}"},
                        headers={"xi-api-key": s.elevenlabs_api_key},
                        json={"inputs": [{"text": text, "voice_id": choice.voice}], "model_id": s.tts_model or ELEVENLABS_DEFAULT_MODEL},
                    )
                else:
                    res = await client.post(
                        f"https://api.elevenlabs.io/v1/text-to-speech/{choice.voice}",
                        params={"output_format": f"pcm_{TTS_SAMPLE_RATE}"},
                        headers={"xi-api-key": s.elevenlabs_api_key},
                        json={"text": text, **({"model_id": s.tts_model} if s.tts_model else {})},
                    )
                res.raise_for_status()
                return await to_8k(res.content)

        return render
    if choice.provider == "deepgram":

        async def render(text: str) -> bytes:
            async with httpx.AsyncClient(timeout=10) as client:
                res = await client.post(
                    "https://api.deepgram.com/v1/speak",
                    params={"model": choice.voice, "encoding": "linear16", "sample_rate": TTS_SAMPLE_RATE, "container": "none"},
                    headers={"Authorization": f"Token {s.deepgram_api_key}"},
                    json={"text": text},
                )
                res.raise_for_status()
                return await to_8k(res.content)

        return render
    if choice.provider == "cartesia":

        async def render(text: str) -> bytes:
            async with httpx.AsyncClient(timeout=10) as client:
                res = await client.post(
                    "https://api.cartesia.ai/tts/bytes",
                    headers={"X-API-Key": s.cartesia_api_key, "Cartesia-Version": "2025-04-16"},
                    json={
                        "model_id": choice.model or DEFAULT_CARTESIA_MODEL,
                        "transcript": text,
                        "voice": {"mode": "id", "id": choice.voice},
                        "output_format": {"container": "raw", "encoding": "pcm_s16le", "sample_rate": TTS_SAMPLE_RATE},
                        **({"generation_config": generation_config(s)} if generation_config(s) else {}),
                    },
                )
                res.raise_for_status()
                return await to_8k(res.content)

        return render
    if not s.telnyx_api_key:
        return None
    from .telnyx_tts import render_clip

    async def render(text: str) -> bytes:
        return await to_8k(await render_clip(api_key=s.telnyx_api_key, voice=choice.voice, text=text, sample_rate=TTS_SAMPLE_RATE))

    return render


def trace_cartesia(svc) -> None:
    """CARTESIA_TRACE=on: log each message sent to Cartesia (text, continue flag, buffer,
    context, ms since the context's first message). Diagnostics for one test turn."""
    import json as _json
    import time as _time

    build = svc._build_msg
    first: dict[str, float] = {}

    def traced(*args, **kwargs):
        msg = build(*args, **kwargs)
        try:
            d = _json.loads(msg)
            ctx = str(d.get("context_id", ""))
            now = _time.monotonic()
            t0 = first.setdefault(ctx, now)
            logger.info(
                f"cartesia_send ctx={ctx[-6:]} +{int((now - t0) * 1000)}ms continue={d.get('continue')} "
                f"max_buffer_delay_ms={d.get('max_buffer_delay_ms')} text={d.get('transcript', '')!r}"
            )
        except Exception:  # noqa: BLE001 - tracing never breaks a call
            pass
        return msg

    svc._build_msg = traced
