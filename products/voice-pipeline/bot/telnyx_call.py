"""Telnyx Call Control actions this service needs: hang up, and the lab recording (voice v6)."""

from __future__ import annotations

import secrets

import httpx
from loguru import logger

from .config import Settings


class CallControl:
    def __init__(self, settings: Settings, transport: httpx.AsyncBaseTransport | None = None):
        self._settings = settings
        self._transport = transport
        self.hangups: list[str] = []

    async def hang_up(self, call_control_id: str) -> bool:
        self.hangups.append(call_control_id)
        if self._settings.hangup_mode == "log":
            logger.info("call_control hangup recorded (HANGUP_MODE=log)")
            return True
        if not self._settings.telnyx_api_key:
            logger.error("call_control hangup skipped: TELNYX_API_KEY missing")
            return False
        url = f"{self._settings.telnyx_api_base}/calls/{call_control_id}/actions/hangup"
        try:
            async with httpx.AsyncClient(transport=self._transport, timeout=5.0) as client:
                res = await client.post(url, headers={"Authorization": f"Bearer {self._settings.telnyx_api_key}"}, json={})
        except httpx.HTTPError as e:
            logger.error(f"call_control hangup failed: {type(e).__name__}")
            return False
        if res.status_code == 200:
            logger.info("call_control hangup ok")
            return True
        # 422 with code 90018: the call already ended.
        if res.status_code == 422 and "90018" in res.text:
            logger.info("call_control hangup: call already ended")
            return True
        logger.error(f"call_control hangup status={res.status_code}")
        return False

    async def is_live_call(self, call_control_id: str) -> bool:
        """Whether Telnyx knows this call and it is up: /ws is public, so a stream
        that names a call Telnyx doesn't have is refused before any work starts.
        Fails open on a network error so a Telnyx API blip never drops a real call."""
        if self._settings.hangup_mode == "log":
            return True
        if not self._settings.telnyx_api_key or not call_control_id:
            return False
        url = f"{self._settings.telnyx_api_base}/calls/{call_control_id}"
        try:
            async with httpx.AsyncClient(transport=self._transport, timeout=3.0) as client:
                res = await client.get(url, headers={"Authorization": f"Bearer {self._settings.telnyx_api_key}"})
        except httpx.HTTPError as e:
            logger.warning(f"call_control status check failed open: {type(e).__name__}")
            return True
        if res.status_code != 200:
            logger.warning(f"call_control status={res.status_code}: stream refused")
            return False
        try:
            return bool(res.json().get("data", {}).get("is_alive", False))
        except ValueError:
            return False

    async def record_start(self, call_control_id: str) -> str | None:
        """Voice v6 (G6): a dual-channel recording of our leg, for the lab only (the caller
        set LAB_RECORD for that shop). Telnyx's answer carries no recording id, so the
        recording is named here: that name is returned and logged, never a URL."""
        if self._settings.hangup_mode == "log" or not self._settings.telnyx_api_key:
            logger.info("lab recording skipped (no Telnyx key or HANGUP_MODE=log)")
            return None
        name = f"otto-lab-{secrets.token_hex(6)}"
        url = f"{self._settings.telnyx_api_base}/calls/{call_control_id}/actions/record_start"
        body = {"format": "mp3", "channels": "dual", "custom_file_name": name, "command_id": name}
        try:
            async with httpx.AsyncClient(transport=self._transport, timeout=5.0) as client:
                res = await client.post(url, headers={"Authorization": f"Bearer {self._settings.telnyx_api_key}"}, json=body)
        except httpx.HTTPError as e:
            logger.warning(f"lab recording failed to start: {type(e).__name__}")
            return None
        if res.status_code != 200:
            logger.warning(f"lab recording failed to start: status={res.status_code}")
            return None
        try:
            rid = (res.json().get("data") or {}).get("recording_id")
        except ValueError:
            rid = None
        logger.info(f"lab recording started: recording_id={rid or '-'} custom_file_name={name}")
        return rid or name
