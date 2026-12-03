"""Client for the Node server's pipeline routes (see the shared contract).

POST /pipeline/calls/start, /pipeline/calls/utterance, /pipeline/calls/ended and
the existing /tools/* routes, all with `authorization: Bearer <PIPELINE_TOKEN>`.
OTTO_API_BASE=fake swaps in the in-process fake server (bot/fake_otto.py).
"""

from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass, field
from typing import Any

import httpx
from loguru import logger

from .config import Settings


START_RETRY_S = 0.6


class OttoApiError(Exception):
    def __init__(self, status: int, route: str):
        super().__init__(f"{route} answered {status}")
        self.status = status
        self.route = route


@dataclass
class ToolSpec:
    name: str
    description: str
    parameters: dict
    path: str


@dataclass
class CallStart:
    tenant_id: str
    call_access: str
    business_name: str
    greeting: str
    timezone: str
    local_date: str
    local_time: str
    caller_phone: str
    prompt: str
    tools: list[ToolSpec]
    questions: list[str]
    max_call_seconds: int = 420
    wrap_up_after_seconds: int = 300
    # How the agent names the owner: a first name, or None for "the owner".
    owner_name: str | None = None
    # Wordings of the greeting; the voice picks one per call (voice v3).
    greeting_variants: list[str] = field(default_factory=list)
    # The shop's call recordings add-on: record both sides of this call (its greetings say "calls are recorded").
    record_call: bool = False

    @classmethod
    def from_json(cls, data: dict) -> "CallStart":
        limits = data.get("limits") or {}
        return cls(
            tenant_id=str(data.get("tenant_id", "")),
            call_access=str(data.get("call_access", "allowed")),
            business_name=str(data.get("business_name", "")),
            greeting=str(data.get("greeting", "")),
            timezone=str(data.get("timezone", "")),
            local_date=str(data.get("local_date", "")),
            local_time=str(data.get("local_time", "")),
            caller_phone=str(data.get("caller_phone", "")),
            owner_name=(str(data.get("owner_name")).strip() or None) if data.get("owner_name") else None,
            prompt=str(data.get("prompt", "")),
            tools=[
                ToolSpec(
                    name=t["name"],
                    description=t.get("description", ""),
                    parameters=t.get("parameters") or {"type": "object", "properties": {}},
                    path=t["path"],
                )
                for t in data.get("tools") or []
                if t.get("name") and str(t.get("path", "")).startswith("/tools/")
            ],
            questions=[str(q) for q in data.get("questions") or []],
            greeting_variants=[str(g) for g in data.get("greeting_variants") or [] if str(g).strip()],
            record_call=data.get("record_call") is True,
            max_call_seconds=int(limits.get("max_call_seconds", 420)),
            wrap_up_after_seconds=int(limits.get("wrap_up_after_seconds", 300)),
        )


@dataclass
class UtteranceAnswer:
    emergency_severity: str | None = None
    emergency_instruction: str | None = None
    next_question: str | None = None
    expects: str | None = None
    hang_up: bool = False
    # 402/503: the server stopped capturing this call (wrap up, hang up).
    capture_stopped: bool = False
    # 409: not this service's call any more (stop posting utterances).
    not_ours: bool = False
    # Voice v3: the server's goals (goal, open_goals, known), passed on as they came.
    goals: dict = field(default_factory=dict)
    # Voice v6: lookups the server ran itself on this line ({tool, arguments, result}).
    lookups: list = field(default_factory=list)

    @classmethod
    def from_json(cls, data: dict | None) -> "UtteranceAnswer":
        data = data or {}
        emergency = data.get("emergency") or {}
        return cls(
            emergency_severity=emergency.get("severity"),
            emergency_instruction=emergency.get("instruction"),
            next_question=data.get("next_question"),
            expects=data.get("expects"),
            hang_up=bool(data.get("hang_up")),
            goals={k: data[k] for k in ("goal", "open_goals", "known") if k in data},
            lookups=[x for x in data.get("lookups") or [] if isinstance(x, dict) and x.get("tool") and isinstance(x.get("result"), dict)],
        )


@dataclass
class Transcript:
    """The call in the message shape /pipeline/calls/ended takes."""

    messages: list[dict[str, Any]] = field(default_factory=list)

    @staticmethod
    def _now() -> str:
        return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + "Z"

    def add(self, role: str, content: str) -> None:
        if content and content.strip():
            self.messages.append({"role": role, "content": content.strip(), "timestamp": self._now()})

    def add_tool_call(self, call_id: str, name: str, arguments_json: str) -> None:
        self.messages.append(
            {
                "role": "assistant",
                "timestamp": self._now(),
                "tool_calls": [{"id": call_id, "type": "function", "function": {"name": name, "arguments": arguments_json}}],
            }
        )

    def add_tool_result(self, call_id: str, content: str) -> None:
        self.messages.append({"role": "tool", "tool_call_id": call_id, "content": content, "timestamp": self._now()})


class OttoApi:
    def __init__(self, settings: Settings, transport: httpx.AsyncBaseTransport | None = None):
        if transport is None and settings.fake_server:
            from .fake_otto import FAKE_SERVER

            transport = FAKE_SERVER.transport()
        base = "http://fake-otto.local" if settings.fake_server else settings.otto_api_base
        self._client = httpx.AsyncClient(
            base_url=base,
            transport=transport,
            timeout=httpx.Timeout(8.0, connect=3.0),
            headers={"authorization": f"Bearer {settings.pipeline_token}"},
        )

    async def aclose(self) -> None:
        await self._client.aclose()

    async def _post(self, route: str, body: dict, headers: dict | None = None, timeout: float | None = None) -> dict:
        started = time.monotonic()
        res = await self._client.post(route, json=body, headers=headers, timeout=timeout)
        logger.info(f"otto_api route={route} status={res.status_code} ms={int((time.monotonic() - started) * 1000)}")
        if res.status_code >= 400:
            raise OttoApiError(res.status_code, route)
        try:
            return res.json()
        except ValueError:
            return {}

    async def start_call(self, call_id: str, to: str, from_: str, started_at: str) -> CallStart:
        body = {"call_id": call_id, "to": to, "from": from_ or "unknown", "started_at": started_at}
        try:
            return CallStart.from_json(await self._post("/pipeline/calls/start", body))
        except OttoApiError as e:
            if e.status != 503:
                raise
        # 503 "Call start is still in progress": a parallel start is slow. Once more.
        await asyncio.sleep(START_RETRY_S)
        return CallStart.from_json(await self._post("/pipeline/calls/start", body))

    async def greetings(self) -> list[dict]:
        """Voice v6: every allow-listed shop's greeting wordings, by the number callers dial."""
        data = await self._post("/pipeline/greetings", {}, timeout=8.0)
        return [g for g in data.get("greetings") or [] if isinstance(g, dict)]

    async def run_tool(self, path: str, call_id: str, arguments: dict) -> dict:
        body = {**arguments, "provider_call_id": call_id}
        return await self._post(path, body, headers={"x-otto-call-id": call_id}, timeout=12.0)

    async def utterance(self, call_id: str, role: str, text: str, at: str) -> UtteranceAnswer:
        try:
            data = await self._post(
                "/pipeline/calls/utterance", {"call_id": call_id, "role": role, "text": text, "at": at}, timeout=4.0
            )
        except OttoApiError as e:
            if e.status in (402, 503):
                return UtteranceAnswer(capture_stopped=True)
            if e.status == 409:
                return UtteranceAnswer(not_ours=True)
            logger.warning(f"otto_api utterance refused status={e.status}")
            return UtteranceAnswer()
        except httpx.HTTPError as e:
            # A timeout must never stall the call.
            logger.warning(f"otto_api utterance unavailable: {type(e).__name__}")
            return UtteranceAnswer()
        return UtteranceAnswer.from_json(data)

    async def end_call(self, call_id: str, ended_at: str, duration_sec: float, from_: str, reason: str, messages: list[dict], lab_recorded: bool = False) -> None:
        body = {
            "call_id": call_id,
            "ended_at": ended_at,
            "duration_sec": round(duration_sec, 1),
            "from": from_ or "unknown",
            "reason": reason,
            "messages": messages,
        }
        # Only a lab recording is kept after the call when the shop's recordings are off (the server deletes the rest).
        if lab_recorded:
            body["lab_recorded"] = True
        for attempt in range(3):
            try:
                await self._post("/pipeline/calls/ended", body, timeout=15.0)
                return
            except OttoApiError as e:
                if e.status < 500:
                    logger.error(f"otto_api ended refused status={e.status}")
                    return
            except httpx.HTTPError as e:
                logger.warning(f"otto_api ended attempt={attempt + 1} failed: {type(e).__name__}")
