"""Call-start warm-ups and the recognizer's word list, shared by the full bot and baseline-0, plus the boot network log.

- Cartesia: the first generation on a call's voice socket paid 0.8-2 s more to its first byte than later ones (real
  call 11: 838 ms on turn 1 against 47-83 ms after; gate runs 1,004-2,041 ms). One tiny throwaway generation goes
  out on the call's own socket while the greeting plays, on a context of its own: the service routes audio only for
  contexts it opened, so its audio is dropped unheard.
- Flux keyterms: the shop's name, the owner's first name, the service-area towns and the trade's words, sent once
  /pipeline/calls/start has answered (one Configure message; Flux is never reconfigured after that).
- Boot: the replica's region and the TCP+TLS connect time to each provider, so geography can be checked on Railway.
"""

from __future__ import annotations

import asyncio
import os
import re
import ssl
import time
import uuid
from urllib.parse import urlparse

from loguru import logger

WARM_TEXT = "Okay."
# Cartesia sends audio and a done message for the throwaway context; the service drops both (no audio context open).
WARM_SOCKET_WAIT_S = 5.0

_TOWN_STATE = re.compile(r"\s+[A-Z]{2}$")
_TRADE = {
    "plumb": ["faucet", "water heater", "toilet", "drain", "leak", "sink"],
    "heating": ["furnace", "AC", "thermostat", "heat pump", "boiler"],
    "hvac": ["furnace", "AC", "thermostat", "heat pump"],
    "electric": ["breaker", "outlet", "panel", "wiring"],
    "roof": ["shingles", "gutter", "leak"],
}


async def warm_cartesia(tts) -> bool:
    """One throwaway generation on the call's Cartesia socket. False when the voice isn't Cartesia or never connected."""
    if not hasattr(tts, "_build_msg") or not hasattr(tts, "_get_websocket"):
        return False
    deadline = time.monotonic() + WARM_SOCKET_WAIT_S
    while getattr(tts, "_websocket", None) is None and time.monotonic() < deadline:
        await asyncio.sleep(0.05)
    if getattr(tts, "_websocket", None) is None:
        logger.info("voice warm-up skipped: socket not open")
        return False
    try:
        context = f"warmup-{uuid.uuid4().hex[:10]}"
        msg = tts._build_msg(text=WARM_TEXT, continue_transcript=False, context_id=context)
        await tts._get_websocket().send(msg)
        logger.info("voice warm-up sent (throwaway context, audio dropped)")
        return True
    except Exception as e:  # noqa: BLE001 - a warm-up never matters to the call
        logger.info(f"voice warm-up skipped: {type(e).__name__}")
        return False


def keyterms(business_name: str, owner_name: str | None, prompt: str) -> list[str]:
    """What callers name on this shop's calls: the shop, the owner, the towns it serves and its trade's words.
    The towns and the trade come from the server's prompt ("Area served: ...", "a small ... shop")."""
    terms: list[str] = []
    if business_name.strip():
        terms.append(business_name.strip())
    if owner_name and owner_name.strip():
        terms.append(owner_name.strip())
    area = re.search(r"Area served: ([^.]+)\.", prompt)
    if area:
        for part in area.group(1).split(","):
            town = _TOWN_STATE.sub("", part.strip())
            if town and not town.isdigit():
                terms.append(town)
    trade = re.search(r"\ba small (.+?) shop\b", prompt)
    words = (trade.group(1) if trade else "").lower()
    for key, extra in _TRADE.items():
        if key in words:
            terms.extend(extra)
    seen: set[str] = set()
    out = []
    for t in terms:
        if t.lower() not in seen:
            seen.add(t.lower())
            out.append(t)
    return out[:20]


async def send_keyterms(worker, stt, terms: list[str]) -> None:
    """One Configure to Flux with the shop's words (no reconnect)."""
    if not terms or worker is None or stt is None or not hasattr(type(stt), "Settings"):
        return
    from pipecat.frames.frames import STTUpdateSettingsFrame

    try:
        await worker.queue_frame(STTUpdateSettingsFrame(delta=type(stt).Settings(keyterm=terms)))
        logger.info(f"recognizer keyterms sent: {len(terms)}")
    except Exception as e:  # noqa: BLE001 - recognition works without them
        logger.info(f"recognizer keyterms skipped: {type(e).__name__}")


async def _connect_ms(host: str, port: int = 443, timeout: float = 5.0) -> tuple[int | None, int | None]:
    """TCP connect, then TLS handshake, in ms (None when it failed)."""
    started = time.monotonic()
    try:
        reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout)
    except Exception:  # noqa: BLE001
        return None, None
    tcp = int((time.monotonic() - started) * 1000)
    tls = None
    try:
        t0 = time.monotonic()
        await asyncio.wait_for(writer.start_tls(ssl.create_default_context(), server_hostname=host), timeout)
        tls = int((time.monotonic() - t0) * 1000)
    except Exception:  # noqa: BLE001
        pass
    finally:
        writer.close()
    return tcp, tls


async def log_network(otto_api_base: str) -> None:
    """Boot: the replica's region and the connect times to each provider, one log line."""
    otto = urlparse(otto_api_base).hostname or "callotto.co"
    hosts = ["api.deepgram.com", "api.telnyx.com", "api.cartesia.ai", otto if otto not in ("127.0.0.1", "localhost") else "callotto.co"]
    results = await asyncio.gather(*(_connect_ms(h) for h in hosts))
    parts = [f"{h} tcp={t if t is not None else '-'}ms tls={s if s is not None else '-'}ms" for h, (t, s) in zip(hosts, results)]
    logger.info(f"boot network: region={os.getenv('RAILWAY_REPLICA_REGION') or '-'} " + "; ".join(parts))
