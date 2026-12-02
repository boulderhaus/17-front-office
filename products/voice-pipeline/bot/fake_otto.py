"""In-process stand-in for the Node server's pipeline routes (OTTO_API_BASE=fake).

Follows the shared contract so the voice service runs end to end before Lane S
lands. Invented shop, 555 numbers only. It checks the same auth rules the real
server will: bearer token on every route, x-otto-call-id equal to the body's
provider_call_id on /tools/*.
"""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass, field

import httpx

FAKE_PROMPT = """You are Sam, the person who answers the phone for Maple Leaf Plumbing, a small plumbing shop.
You're on a live phone call. You talk like a friendly local receptionist: short, warm, plain.

GOALS, in order, one at a time:
1. Find out what's going on, in the caller's own words.
2. The service address, then check it with check_service_area.
3. Offer to check when a plumber can come, using check_availability.
4. Get their name and the best callback number, then save it with save_intake.
5. Confirm the time window from the tool, say goodbye: Dale calls them back to lock it in.

RULES
- Never state a price, time or coverage that a tool did not return.
- If anything sounds like gas, fire, sparks or flooding near power: the safety line first.
- If someone sincerely asks, you're a virtual assistant for the shop. Say it plainly.
- Call lookups right away, with no "one sec" of your own: the line plays a short hold if the answer is slow.
- The owner is Dale. Say Dale, never he or she.

SPEAKING
- 4 to 18 words per reply, one idea, then stop. Fragments and contractions are fine.
- Reuse the caller's own words for the problem.
- No lists. No recap until the goodbye. Don't end every reply with a question.
- Never say certainly, absolutely, of course, I'd be happy to.
Local date Tuesday December 1, time 10:12 a.m."""

def _prompt() -> str:
    path = os.getenv("FAKE_PROMPT_FILE")
    if path and os.path.exists(path):
        with open(path) as f:
            return f.read()
    return FAKE_PROMPT


FAKE_TOOLS = [
    {
        "name": "check_availability",
        "description": "Find the next open arrival windows for a plumber visit.",
        "parameters": {
            "type": "object",
            "properties": {"issue": {"type": "string", "description": "The problem in the caller's words."}},
            "required": ["issue"],
        },
        "path": "/tools/check-availability",
    },
    {
        "name": "check_service_area",
        "description": "Check whether the caller's address is inside the shop's service area.",
        "parameters": {
            "type": "object",
            "properties": {"address": {"type": "string", "description": "The full service address."}},
            "required": ["address"],
        },
        "path": "/tools/check-service-area",
    },
    {
        "name": "save_intake",
        "description": "Save the caller's name, callback number and issue for the shop.",
        "parameters": {
            "type": "object",
            "properties": {
                "caller_name": {"type": "string"},
                "callback_number": {"type": "string"},
                "issue": {"type": "string"},
            },
            "required": ["issue"],
        },
        "path": "/tools/save-intake",
    },
]


@dataclass
class FakeOttoServer:
    token: str = ""
    call_access: str = "allowed"
    requests: list[dict] = field(default_factory=list)
    # Test knobs: answer the next N starts with 503, force an utterance status.
    start_busy: int = 0
    utterance_status: int | None = None

    def reset(self, call_access: str = "allowed") -> None:
        self.requests.clear()
        self.call_access = call_access

    def transport(self) -> httpx.MockTransport:
        return httpx.MockTransport(self.handle)

    def _expected_token(self) -> str:
        return self.token or os.getenv("PIPELINE_TOKEN", "")

    def handle(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        body = json.loads(request.content or b"{}")
        auth = request.headers.get("authorization", "")
        self.requests.append({"path": path, "body": body, "call_id_header": request.headers.get("x-otto-call-id")})
        expected = self._expected_token()
        if not expected or auth != f"Bearer {expected}":
            return httpx.Response(401, json={"error": "unauthorized"})
        if path == "/pipeline/calls/start":
            if self.start_busy > 0:
                self.start_busy -= 1
                return httpx.Response(503, json={"error": "Call start is still in progress"})
            return httpx.Response(200, json=self._start(body))
        started = any(r["path"] == "/pipeline/calls/start" and r["body"].get("call_id") == body.get("call_id") for r in self.requests)
        if path == "/pipeline/calls/utterance":
            if not started:
                return httpx.Response(409, json={"error": "not a pipeline call"})
            if self.utterance_status:
                return httpx.Response(self.utterance_status, json={"error": "capture stopped"})
            return httpx.Response(200, json=self._utterance(body))
        if path == "/pipeline/calls/ended":
            # 200 on every repeat (the server finalizes once).
            return httpx.Response(200, json={"ok": True})
        if path.startswith("/tools/"):
            if request.headers.get("x-otto-call-id") != body.get("provider_call_id"):
                return httpx.Response(400, json={"error": "call id mismatch"})
            return httpx.Response(200, json=self._tool(path, body))
        return httpx.Response(404, json={"error": "not found"})

    def _start(self, body: dict) -> dict:
        greeting = {
            "forwarding_check": "Forwarding check complete. Goodbye.",
            "blocked_daily_limit": "Sorry, this line can't take another call from your number today. Please call the shop directly.",
        }.get(self.call_access, "Maple Leaf Plumbing, this is Sam. What's going on?")
        return {
            "tenant_id": "tenant_fake_1",
            "call_access": self.call_access,
            "business_name": "Maple Leaf Plumbing",
            "greeting": greeting,
            "timezone": "America/New_York",
            "local_date": "2026-12-01",
            "local_time": "10:12",
            "caller_phone": body.get("from", "unknown"),
            # Harness only: FAKE_PROMPT_FILE runs a call on the server's real prompt text.
            "prompt": _prompt(),
            "owner_name": "Dale",
            "tools": FAKE_TOOLS if self.call_access == "allowed" else [],
            "questions": ["Is the water shut off?"],
            "limits": {"max_call_seconds": 420, "wrap_up_after_seconds": 300},
        }

    def _utterance(self, body: dict) -> dict:
        text = str(body.get("text", "")).lower()
        if body.get("role") == "user" and re.search(r"\b(gas|smoke|sparks?|fire)\b", text):
            return {
                "emergency": {
                    "severity": "life_safety",
                    "instruction": "Tell them to leave the house now and call 911 from outside, then say the shop is being alerted.",
                }
            }
        if body.get("role") == "user" and re.search(r"\b(flood(?:ing)?|burst)\b", text):
            return {"emergency": {"severity": "urgent", "instruction": "Tell them to shut off the main water valve if they safely can."}}
        user_lines = [r for r in self.requests if r["path"] == "/pipeline/calls/utterance" and r["body"].get("role") == "user" and r["body"].get("call_id") == body.get("call_id")]
        if body.get("role") == "user" and len(user_lines) == 1:
            return {"next_question": 'next, ask the caller: "Is the water shut off?"', "expects": "yes_no"}
        if body.get("role") == "user" and re.search(r"\b(that's all|that's it|nope, that's it)\b", text):
            return {"next_question": 'next, say goodbye: "Thanks for calling, bye now."', "expects": "free", "hang_up": True}
        return {}

    def _tool(self, path: str, body: dict) -> dict:
        if path == "/tools/check-service-area":
            return {
                "status": "covered",
                "message": "The address is inside the owner-configured service area. Continue intake.",
                "say": "Good news, we do cover Lakeview.",
                "say_variants": ["Good news, we do cover Lakeview.", "Yep, Lakeview's in our area.", "Okay, Lakeview, we go out there all the time."],
                "wrap_up": False,
                "next_question": 'next, ask the caller: "When would you like someone out?"',
                "expects": "time",
            }
        if path == "/tools/check-availability":
            return {
                "status": "ok",
                "windows": ["tomorrow between 8 and 10 a.m.", "tomorrow between 1 and 3 p.m."],
                "say": "The first opening is tomorrow between 8 and 10 in the morning.",
                "say_variants": [
                    "The first opening is tomorrow between 8 and 10 in the morning.",
                    "I've got tomorrow between 8 and 10 in the morning, or 1 to 3.",
                ],
                "wrap_up": False,
                "next_question": 'next, ask the caller: "Which window works for you?"',
                "expects": "time",
            }
        if path == "/tools/save-intake":
            return {"status": "saved", "wrap_up": True, "next_question": 'next, ask the caller: "Anything else I can help with?"', "expects": "free"}
        return {"status": "unavailable", "say": "Sorry, I can't do that on this call."}


FAKE_SERVER = FakeOttoServer()
