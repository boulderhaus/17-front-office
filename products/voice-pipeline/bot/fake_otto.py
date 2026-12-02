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


# Voice v3: the server's goals (ai-front-office src/voice/pipeline-goal.ts), mirrored for the harness.
_WHY = {
    "name": ("their name", "so Dale knows who to ask for", "name", None),
    "callback": ("best callback number (is the one they're calling from good?)", "so Dale can reach them", "yes_no", "Never read the number out loud."),
    "address": ("where the job is", "so Dale knows where the job is", "address", "Only a street: ask the city too."),
    "area": ("coverage: call check_service_area with what they said", "the shop only covers its own area", "free", "A lookup: never guess coverage."),
    "times": (
        "a time for the visit",
        "so Dale can come out",
        "time",
        'Call check_availability. Two or more open: offer exactly two, as a choice. One: offer it. None: say so with the reason and Dale\'s name, then ask what day is best, so Dale knows. Never a bare "what day and time suits you?".',
    ),
    "question_1": ('the shop\'s own question 1: "Do you have pets?" (in your own words)', "so Dale knows before coming out", "free", "Near the end, with the reason, never bare in the middle."),
    "recap": ("wrapping up: a short recap in their own words only if a time was booked or promised, otherwise just what happens next; then whether there's anything else", "so nothing's missed", "free", "One turn. The callback is said once a call: leave it out here if it was said already."),
    "goodbye": ("the goodbye", "everything is taken", "free", "Say what happens next and why (Dale gets this now and will call), unless that was said already, then thanks and bye. Ask nothing."),
}
NO_SLOTS = "Nothing open then. If you have not yet, call check_availability once more with a window from the next day to a week out, and offer those."
_ASKS = [
    ("question_1", re.compile(r"\b(pets?|dogs?|cats?|animals?)\b", re.I)),
    ("address", re.compile(r"\b(address|street|where (?:is|are|'s)|whereabouts|what city)\b", re.I)),
    ("callback", re.compile(r"\b(number|reach you|call you back at)\b", re.I)),
    ("name", re.compile(r"\b(your name|who (?:am i|is this)|name)\b", re.I)),
    ("times", re.compile(r"\b(which (?:one|works)|what day|or \w+ at|morning|afternoon|works better|better for you|day is best)\b", re.I)),
    ("recap", re.compile(r"\b(anything else)\b", re.I)),
]
_ADDRESS = re.compile(r"\b(?:\d{1,5}|(?:[a-z]+[\s-]){1,3})\s*\w+\s+(?:street|st|lane|ln|avenue|ave|road|rd|drive|dr|court|way)\b", re.I)
_DONE = re.compile(r"\b(that's it|that's all|nope|no,? that's|all set|nothing else)\b", re.I)


@dataclass
class _Call:
    known: dict = field(default_factory=dict)
    done: set = field(default_factory=set)
    last_assistant: str = ""
    user_lines: int = 0
    empty_looks: int = 0
    emergency: bool = False
    times_looked: bool = False


@dataclass
class FakeOttoServer:
    token: str = ""
    call_access: str = "allowed"
    requests: list[dict] = field(default_factory=list)
    # Test knobs: answer the next N starts with 503, force an utterance status.
    start_busy: int = 0
    utterance_status: int | None = None
    # Harness knob: "two" open times, or "none" (nothing open on either look).
    availability: str = "two"
    calls: dict = field(default_factory=dict)

    def reset(self, call_access: str = "allowed", availability: str = "two") -> None:
        self.requests.clear()
        self.calls.clear()
        self.call_access = call_access
        self.availability = availability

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
        if path == "/pipeline/greetings":
            return httpx.Response(200, json={"greetings": [{"to": "+15550100222", "variants": self._start({})["greeting_variants"]}]} if self.call_access == "allowed" else {"greetings": []})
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
        }.get(self.call_access, "Thanks for calling Maple Leaf Plumbing, this is Otto. How can I help?")
        return {
            "tenant_id": "tenant_fake_1",
            "call_access": self.call_access,
            "business_name": "Maple Leaf Plumbing",
            "greeting": greeting,
            **(
                {
                    "greeting_variants": [
                        "Thanks for calling Maple Leaf Plumbing, this is Otto. How can I help?",
                        "Maple Leaf Plumbing, this is Otto. How can I help?",
                        "Thanks for calling Maple Leaf Plumbing, Otto speaking. What's going on?",
                    ]
                }
                if self.call_access == "allowed"
                else {}
            ),
            "timezone": "America/New_York",
            "local_date": "2026-12-01",
            "local_time": "10:12",
            "caller_phone": body.get("from", "unknown"),
            # Harness only: FAKE_PROMPT_FILE runs a call on the server's real prompt text.
            "prompt": _prompt(),
            "owner_name": "Dale",
            "tools": FAKE_TOOLS if self.call_access == "allowed" else [],
            "questions": ["Do you have pets?"],
            "limits": {"max_call_seconds": 420, "wrap_up_after_seconds": 300},
        }

    def _call(self, call_id: str) -> _Call:
        return self.calls.setdefault(call_id, _Call())

    def goals(self, call_id: str) -> dict:
        """The server's goals for this call as the fake knows it (voice/pipeline-goal.ts's shape)."""
        c = self._call(call_id)
        order = ["safety_done", "name", "callback", "address"] if c.emergency else ["name", "callback", "address", "area", "times", "question_1", "recap"]
        open_ = [g for g in order if g in _WHY and g not in c.done]
        gid = open_[0] if open_ else "goodbye"
        about, why, expects, policy = _WHY[gid]
        goal = {"id": gid, "about": about, "why": why, "expects": expects, **({"policy": policy} if policy else {})}
        if gid == "question_1":
            goal["when"] = "near_end"
        return {"goal": goal, "open_goals": open_ or ["goodbye"], "known": dict(c.known)}

    def _utterance(self, body: dict) -> dict:
        call_id = str(body.get("call_id"))
        c = self._call(call_id)
        text = str(body.get("text", ""))
        low = text.lower()
        if body.get("role") == "assistant":
            c.last_assistant = text
            return {}
        c.user_lines += 1
        if c.user_lines == 1:
            c.known["problem"] = text[:160]
        if re.search(r"\b(gas|smoke|sparks?|fire)\b", low):
            c.emergency = True
            return {
                "emergency": {
                    "severity": "life_safety",
                    "instruction": "Tell them to leave the house now and call 911 or the gas utility from outside, then say the shop is being alerted.",
                }
            }
        if re.search(r"\b(flood(?:ing)?|burst)\b", low):
            return {"emergency": {"severity": "urgent", "instruction": "Tell them to shut off the main water valve if they safely can."}}
        # What the caller answered: the goal the agent last asked about, plus anything volunteered.
        asked = next((gid for gid, pattern in _ASKS if pattern.search(c.last_assistant)), None)
        m = re.search(r"\b(?:my name is|name's|this is|[Ii]t's)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)", text)
        if m and (asked == "name" or "name" in low):
            c.known["name"] = m.group(1)
            c.done.add("name")
        elif asked == "name" and text.strip():
            c.known["name"] = re.sub(r"^(?:it's|this is|i'm)\s+", "", text.strip(" ."), flags=re.I)[:40]
            c.done.add("name")
        lookups = []
        if _ADDRESS.search(text):
            c.known["address"] = _ADDRESS.search(text).group(0)
            c.done.add("address")
            if "area" not in c.done:
                # Voice v6: the server checks the area itself on the heard address, then the open times.
                args = {"address": c.known["address"]}
                lookups.append({"tool": "check_service_area", "arguments": args, "result": self._tool("/tools/check-service-area", {**args, "provider_call_id": call_id})})
                if lookups[0]["result"].get("status") == "covered" and not c.times_looked:
                    c.times_looked = True
                    lookups.append({"tool": "check_availability", "arguments": {}, "result": self._tool("/tools/check-availability", {"provider_call_id": call_id})})
        if asked == "callback":
            c.known["callback"] = "taken (never read it out)"
            c.done.add("callback")
        if asked == "question_1":
            c.known['answer: Do you have pets?'] = text[:80]
            c.done.add("question_1")
        if asked == "times" and not re.search(r"\?", text):
            c.known["preferred time"] = text[:80]
            c.done.add("times")
        if asked == "recap" or (c.done >= {"name", "callback", "address"} and _DONE.search(text)):
            if _DONE.search(text):
                c.done.add("recap")
                return {"next_question": 'Say: "Thanks for calling. Dale will call you back soon. Bye!"', "expects": "free", "hang_up": True}
        if c.emergency and c.done >= {"name", "callback", "address"}:
            return {"next_question": 'Say: "Dale has been alerted and will call you right back. Stay safe. Bye!"', "expects": "free", "hang_up": True}
        g = self.goals(call_id)
        hint = {"name": "Can I get your name?", "callback": "Is the number you're calling from the best callback number?"}.get(g["goal"]["id"])
        if c.user_lines == 1 and not hint:
            hint = "Can I get your name?"
        return {**({"next_question": f'next, ask the caller: "{hint}"'} if hint else {}), "expects": g["goal"]["expects"], **g, **({"lookups": lookups} if lookups else {})}

    def _tool(self, path: str, body: dict) -> dict:
        call_id = str(body.get("provider_call_id"))
        c = self._call(call_id)
        if path == "/tools/check-service-area":
            if not re.search(r"\d|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|hundred)\b", str(body.get("address", "")), re.I):
                # As the server does: no house number, no check (the model must ask).
                return {"status": "incomplete", "message": "That is not a full address. Ask for the house number and street.", "wrap_up": False, **self.goals(call_id)}
            c.done.update({"area", "address"})
            c.known["coverage"] = "covered"
            if body.get("address"):
                c.known.setdefault("address", str(body["address"])[:80])
            return {
                "status": "covered",
                "message": "The address is inside the owner-configured service area. Continue intake.",
                "say": "Good news, you're in our area.",
                "say_variants": ["Good news, you're in our area.", "Yep, we go out that way all the time.", "Okay, good, that's in our area."],
                "wrap_up": False,
                **self.goals(call_id),
            }
        if path == "/tools/check-availability":
            if self.availability == "none":
                c.empty_looks += 1
                c.known["calendar"] = "looked: nothing open"
                if c.empty_looks < 2:
                    return {"status": "pending", "slots": [], "message": NO_SLOTS, "wrap_up": False, **self.goals(call_id)}
                c.done.add("times_looked")
                lines = [
                    "Hmm, nothing's open on the calendar right now, so Dale will have to see what can move around.",
                    "The calendar's full for now, so Dale will look at what can be shuffled.",
                    "I don't see an opening yet, so Dale will check what can move.",
                ]
                return {"status": "pending", "slots": [], "message": NO_SLOTS, "say": lines[0], "say_variants": lines, "wrap_up": False, **self.goals(call_id)}
            c.known["calendar"] = "looked: times offered"
            lines = ["Okay, I've got tomorrow at 8 AM or 1 PM.", "I can do tomorrow at 8 AM or 1 PM.", "There's tomorrow at 8 AM or 1 PM."]
            return {
                "status": "ok",
                "windows": ["tomorrow at 8 AM", "tomorrow at 1 PM"],
                "say": lines[0],
                "say_variants": lines,
                "wrap_up": False,
                **self.goals(call_id),
                "expects": "time",
            }
        if path == "/tools/save-intake":
            for key, field_name in (("caller_name", "name"), ("service_address", "address")):
                if body.get(key):
                    c.known.setdefault(field_name, str(body[key])[:80])
                    c.done.add(field_name)
            return {"status": "saved", "wrap_up": False, **self.goals(call_id)}
        return {"status": "unavailable", "say": "Sorry, I can't do that on this call."}


FAKE_SERVER = FakeOttoServer()
