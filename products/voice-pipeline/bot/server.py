"""FastAPI app: POST /texml, WS /ws, GET /health.

    uvicorn bot.server:app --host 0.0.0.0 --port $PORT
"""

from __future__ import annotations

import os
import sys
from html import escape

import asyncio
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request, Response, WebSocket
from loguru import logger

from . import providers
from .acks import clip_kinds, library_for
from .config import Settings
from .otto_api import OttoApi
from .pipeline import ACTIVE_CALLS, greeting_cache, run_call
from .warmup import log_network

logger.remove()
logger.add(sys.stderr, level=os.getenv("LOG_LEVEL", "INFO"))

settings = Settings.from_env()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # Render the acknowledgement clips once, before the first call needs them.
    tts = providers.pick_tts(settings)
    lib = library_for(providers.clip_key(settings, tts), providers.ack_renderer(settings, tts), settings.ack_cache_dir)
    kinds = clip_kinds(settings.ack_mode, settings.openers)
    task = asyncio.create_task(lib.ensure(kinds)) if kinds else None
    # Voice v6 (G1): every allow-listed shop's greeting rendered before its first call.
    warm = asyncio.create_task(_warm_greetings(tts)) if settings.early_greeting and settings.pipeline_token else None
    # Where this replica runs and how far each provider is (Railway geography check).
    net = asyncio.create_task(log_network(settings.otto_api_base))
    # BOT_MODE=s2s: the greetings in the speech-to-speech model's own voice (bot/s2s.py).
    s2s_warm = None
    if os.getenv("BOT_MODE", "").strip().lower() == "s2s" and settings.early_greeting and settings.pipeline_token:
        from .s2s import warm_greetings

        s2s_warm = asyncio.create_task(warm_greetings(settings))
    yield
    if warm:
        warm.cancel()
    if s2s_warm:
        s2s_warm.cancel()
    net.cancel()
    # SIGTERM: uvicorn stops accepting new connections and waits for open calls
    # (--timeout-graceful-shutdown, set to the longest call in the Dockerfile).
    logger.info(f"shutting down: {len(ACTIVE_CALLS)} active calls drained")
    if task:
        task.cancel()


async def _warm_greetings(tts) -> None:
    api = OttoApi(settings)
    try:
        await greeting_cache(settings).warm(api.greetings, providers.clip_key(settings, tts), providers.ack_renderer(settings, tts))
    finally:
        await api.aclose()


app = FastAPI(lifespan=lifespan)


def texml_for(host: str, otto_base: str) -> str:
    """Connect the call's audio to /ws. If the stream drops, Telnyx moves on to the
    <Redirect>: the server's fallback (owner calls back, takes a message), so a
    dropped stream never leaves the caller in dead air (contract A7)."""
    stream_url = escape(f"wss://{host}/ws", quote=True)
    fallback = escape(f"{otto_base}/texml/pipeline-fallback", quote=False)
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        "<Response><Connect>"
        f'<Stream url="{stream_url}" bidirectionalMode="rtp" bidirectionalCodec="PCMU"/>'
        "</Connect>"
        f'<Redirect method="POST">{fallback}</Redirect>'
        "</Response>"
    )


@app.get("/health")
async def health():
    return {
        "ok": True,
        "pipeline_token": bool(settings.pipeline_token),
        "fake_server": settings.fake_server,
        "active_calls": len(ACTIVE_CALLS),
    }


@app.api_route("/texml", methods=["GET", "POST"])
async def texml(request: Request):
    host = settings.voice_public_host or request.headers.get("x-forwarded-host") or request.headers.get("host", "")
    otto_base = "https://callotto.co" if settings.fake_server else settings.otto_api_base
    return Response(content=texml_for(host, otto_base), media_type="application/xml")


@app.websocket("/ws")
async def ws(websocket: WebSocket):
    await websocket.accept()
    if os.getenv("BOT_MODE", "").strip().lower() == "s2s":
        # Speech to speech (bot/s2s.py): Gemini Live hears, decides and speaks. Only when asked for.
        from .s2s import run_call as run_s2s

        await run_s2s(websocket, settings)
        return
    if os.getenv("BOT_MODE", "").strip().lower() == "baseline":
        # E2 baseline-0 (bot/baseline.py): the plain bot, only when asked for. Default: the full bot below.
        from .baseline import run_call as run_baseline

        await run_baseline(websocket, settings)
        return
    await run_call(websocket, settings)


if settings.fake_server:
    from .fake_otto import FAKE_SERVER

    @app.get("/debug/fake-otto")
    async def fake_otto_requests():
        return {"requests": FAKE_SERVER.requests}

    @app.post("/debug/voice")
    async def debug_voice(mode: str = "drop"):
        """Harness only: drop the active calls' voice socket mid-reply.
        drop: close it once. break: close it and make reconnects fail.
        break_all: break the Telnyx backup too."""
        killed = 0
        for session in list(ACTIVE_CALLS):
            targets = [session.tts_primary] + ([session.tts_backup] if mode == "break_all" else [])
            for tts in targets:
                if tts is None:
                    continue
                if mode in ("break", "break_all") and hasattr(tts, "_ws_url"):
                    tts._ws_url = "wss://127.0.0.1:9/dead"
                ws = getattr(tts, "_websocket", None)
                if ws is not None:
                    ws.close_timeout = 0.2
                    await ws.close()
                    killed += 1
        return {"killed": killed}

    @app.post("/debug/fake-otto/reset")
    async def fake_otto_reset(request: Request):
        body = await request.json() if (await request.body()) else {}
        FAKE_SERVER.reset(body.get("call_access", "allowed"), body.get("availability", "two"))
        return {"ok": True}
