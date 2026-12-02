"""baseline-0 (E2): the plain bot, chosen with BOT_MODE=baseline. Default stays the full bot (pipeline.py).

One model writes each reply and streams it into one Cartesia context; nothing else edits, adds to or splices
into that turn:

    Telnyx transport -> Deepgram Flux -> stock context aggregator -> talking model (Telnyx inference)
    -> Cartesia -> Telnyx transport

- Flux is configured once (eot_threshold 0.7, eot_timeout_ms 1000-1200) and never reconfigured. Its eager end of
  turn starts the model early; Pipecat's speculation gate holds that draft until Flux commits the turn, so audio
  never goes out on a guess.
- No openers, hold clips, style enforcer, say lines, STATE steering, re-ask machinery or merge/withdraw.
- Kept: the cached greeting, every line posted to the Otto server (its answers are not acted on, except that a
  call it no longer takes is ended), turn_metrics and call_metrics log lines, the prompt's emergency rule, the
  hang-up after Otto's goodbye, one silence check-in, the call's time limit, and four tools: check_service_area,
  check_availability, save_intake and book_slot. book_slot is refused here for an address check_service_area
  never ran on.
- The prompt is the server's pipeline prompt minus the STATE note and the office-lookup lines, plus five turn
  rules and a split safety turn (the warning alone first, the intake on the next turn).
- The whole transcript stays in context (an append-only prefix, so Telnyx's prompt cache holds it).

Env: BOT_MODE=baseline; LLM_MODEL (default anthropic/claude-haiku-4-5); LLM_API_KEY_REF (the Telnyx integration
secret for a model that needs a customer key, e.g. "openai"); BASELINE_EOT_TIMEOUT_MS (1000-1200, default 1000).
"""

from __future__ import annotations

import asyncio
import json
import os
import random
import re
import sys
import time
from dataclasses import dataclass, field

from fastapi import WebSocket
from loguru import logger
from pipecat.adapters.llm.schemas.function_schema import FunctionSchema
from pipecat.adapters.llm.schemas.tools_schema import ToolsSchema
from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    EndFrame,
    Frame,
    FunctionCallResultProperties,
    InterruptionFrame,
    InputAudioRawFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMMessagesAppendFrame,
    LLMTextFrame,
    MetricsFrame,
    TTSSpeakFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair, LLMUserAggregatorParams
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.runner.utils import parse_telephony_websocket
from pipecat.transports.websocket.fastapi import FastAPIWebsocketParams, FastAPIWebsocketTransport
from pipecat.workers.runner import WorkerRunner

from . import providers
from .config import TELNYX_AI_BASE, Settings
from .greeting import EarlyGreeting, PumpedWebSocket
from .playout import MarkingTelnyxSerializer
from .otto_api import CallStart, OttoApi, OttoApiError, ToolSpec, Transcript
from .telnyx_call import CallControl
from .warmup import keyterms, send_keyterms, warm_cartesia

DEFAULT_MODEL = "anthropic/claude-haiku-4-5"
def _env_float(name: str, default: float, lo: float, hi: float) -> float:
    try:
        return max(lo, min(hi, float(os.getenv(name, str(default)))))
    except ValueError:
        return default


# Flux's documented ranges (Grok B11): eot_threshold 0.5-1.0, eager 0.3-0.9 and never above it. Try 0.6 / 0.4 / 800.
EOT_THRESHOLD = _env_float("BASELINE_EOT_THRESHOLD", 0.7, 0.5, 1.0)
# Eager 0.4 (Deepgram's "low-latency mode", Grok speed review): the draft starts earlier and is still held until
# EndOfTurn, so it costs model calls, not false starts. Flux's eager transcript equals the EndOfTurn one unless resumed.
EAGER_EOT_THRESHOLD = min(_env_float("BASELINE_EAGER_EOT_THRESHOLD", 0.4, 0.3, 0.9), EOT_THRESHOLD)
# Pipecat logs Flux's EndOfTurn trigger at DEBUG only (deepgram/flux/stt_base.py:1005); surface that one line so turns
# the eot_timeout_ms backstop ended can be counted (not when the log is already at DEBUG: it would print twice).
if os.getenv("LOG_LEVEL", "INFO").upper() != "DEBUG":
    logger.add(sys.stderr, level="DEBUG", filter=lambda r: r["function"] == "_handle_end_of_turn" and "stopped speaking" in r["message"])
MAX_TOKENS = 250
LIMIT_LINE = "I've got to let you go now. The shop has all your details. Bye now."
STOPPED_LINE = "I've got to let you go now. Someone from the shop will call you back. Bye now."
NOT_LET_IN_LINE = "Sorry, this line can't take this call right now. Please call the shop directly. Bye now."
# Otto telling the caller the owner will call them (the gate's own pattern, plus "reach out" and "be in touch").
CALLBACK = re.compile(r"\b(call (?:you )?back|call you (?:to|with|about)|give you a (?:quick )?call|get back to you|reach out|be in touch|call to (?:confirm|set|lock))\b", re.I)
# A line that promises a lookup ("let me see what's open") with no tool behind it (real call 12: 8 s of silence).
PROMISE = re.compile(r"\b(?:let me|lemme|i'll|i will|i'm going to|gonna)\s+(?:just\s+|quickly\s+)?(?:check|see|look|pull up|find out|take a look)\b", re.I)
STUB_NOTE = "(Your last reply stopped mid-sentence. Say the whole thought in one sentence, with your next move.)"
PROMISE_NOTE = "(You said you'd check, but no lookup ran. If a tool does it, call it now; if not, say in one short line what happens next.)"
GOODBYE = re.compile(r"\b(?:good)?bye\b|\bhave a (?:good|great|nice) (?:one|day|night|evening|afternoon)\b|\btake care\b(?!\s+of)", re.I)
TOOLS = ("check_service_area", "check_availability", "save_intake", "book_slot")
# What the model sees of a tool's answer: the facts, never the server's steering (goals, next question, say lines).
# Not "missing": a list of server fields (service_category among them) read as "ask for these again" (Grok B6).
RESULT_KEYS = ("ok", "status", "message", "slots", "spokenSummary", "timezone", "wrap_up", "emergency", "instruction")

SAVE_INTAKE = ToolSpec(
    name="save_intake",
    description=(
        "Save what the caller told you for the owner, in their own words. Call it once, in the same turn as your goodbye "
        "line, with everything you have."
    ),
    parameters={
        "type": "object",
        "properties": {
            "caller_name": {"type": "string", "description": "The caller's name as they said it."},
            "callback_number": {"type": "string", "description": "Best number to call back, E.164; the Caller ID unless they gave another."},
            "service_address": {"type": "string", "description": "Where the work is, as the caller said it, with the town."},
            "problem_description": {"type": "string", "description": "What's wrong, in the caller's words."},
            "access_notes": {"type": "string", "description": "When they'd like the visit ('Prefers: ...') and anything about getting in."},
            "extra_answer_1": {"type": "string", "description": "Their answer to the shop's own question, if asked."},
        },
        "required": [],
    },
    path="/tools/save-intake",
)


# ---------------------------------------------------------------------------- the prompt


TURN_RULES = """# Turn rules
1. One or two sentences per turn.
2. At most one question per turn, at the end.
3. One flowing sentence: a few words reacting to what they said, joined to your next move with a comma or "and". Never a short sentence on its own like "Thanks, Sam." Never a bare one-word turn.
4. The recap is one line: what, where and when. It never repeats the callback, and never says "you're all set" or "booked" unless book_slot came back confirmed.
5. Call check_service_area, check_availability or book_slot straight away, with no words before the call; speak once the result is back. Never say you'll check something without calling the tool in the same turn. Call save_intake only in the same turn as your goodbye line.
6. If your last line was cut off, say what you meant in full, in new words. Never repeat a cut-off fragment.
7. The caller's words come through speech recognition and can be slightly off. Go with the likely meaning; if a name, number or street really doesn't make sense, ask about just that piece once ("sorry, was that 318?"). Never mention a transcript or audio.
8. Asked what it costs: say plainly you can't give a number, the owner goes over pricing with them, and carry on with the call in the same turn. Never guess a range or a fee.
9. If the caller's whole turn is just "okay", "yeah" or "mm-hmm", carry on with what comes next; don't ask "anything else?" and don't repeat yourself.
10. A town in the Area served list (in the Facts) is covered: say so plainly, with no lookup. Call check_service_area only for a town not on that list or an address you're unsure of."""

# Research 1202 section 1: three made-up calls that show rhythm only (static, so they stay in the cached prefix).
EXAMPLES = """# How it sounds (made-up calls that show rhythm only; never reuse their lines, details or order)
<example>
Caller: Hi, um, my water heater's leaking, there's water all over the garage.
Otto: Oh no, okay, is it still pouring out, or more of a slow drip now?
Caller: Kind of a slow drip from the bottom.
Otto: Gotcha, a drip from the bottom of the tank, and who am I talking with?
Caller: Dana.
Otto: Thanks, Dana, can the owner reach you on this number?
Caller: Yeah, that's my cell.
Otto: Perfect, and what's the address there, with the town?
Caller: 1420 Ridge Road in Bellville.
(Otto calls check_service_area: covered. Otto offers two of the open times.)
</example>
<example>
Caller: Yeah, how much do you guys charge to come look at a furnace?
Otto: I can't give you a number on the phone, the owner goes over pricing with you, so what's the furnace doing?
Caller: Blowing cold air. It's like fifty-five in here.
Otto: Oof, okay, cold air and fifty-five inside, how long's it been like that?
Caller: Since last night. Is it gonna be expensive?
Otto: Hmm, honestly I can't say till the owner sees it, I'd hate to guess wrong, and what's your name?
</example>
<example>
(Later in a call; Otto already has the name and number.)
Caller: So the kitchen sink's backed up, now the dishwasher won't drain either, and I've got people coming Saturday.
Otto: Ah, bad timing, the sink and the dishwasher both, what's the address there?
Caller: It's on Clark, near the Publix, in Oakdale.
Otto: Okay, Clark near the Publix in Oakdale, and what's the house number?
Caller: 318.
(Otto calls check_service_area: covered, but nothing is open this week.)
Otto: You're in our area, but nothing's open this week, so the owner's going to ring you to see what can move. Anything else for the owner?
Caller: Nope, that's it.
Otto: Alright, thanks for calling, bye now.
</example>"""

SAFETY = """# Safety
Gas or smoke smell, a carbon monoxide alarm or fire: your next turn is only the warning: tell them to leave the building now and call 911 or the gas utility from outside, in one or two sentences, with no other question. On the turn after, once they're out, get only their name, number and where they are, then say goodbye: the owner has been alerted and will call them back."""

TOOL_LINES = [
    "- Coverage: a town in the Area served list is covered. check_service_area only for an unlisted town or an unclear address.",
    "- check_availability once the address is covered (from now to a week out). Offer only times it returned.",
    "- book_slot only after they pick one of the offered times, with the address they gave.",
    "- save_intake once, together with your goodbye line. Never mention saving.",
]
# The open times were fetched at call start (P-A): no lookup on the times turn.
TOOL_LINES_PREFETCHED = [
    "- Coverage: a town in the Area served list is covered. check_service_area only for an unlisted town or an unclear address.",
    "- Once the address is covered, offer the open times below; offer only those.",
    "- book_slot only after they pick one of those times, with its exact slot_start and the address they gave.",
    "- save_intake once, together with your goodbye line. Never mention saving.",
]
# No calendar, or nothing open (real call 12: "let me see what's open" and 8 s of silence): nothing to look up or book.
TOOL_LINES_NO_TIMES = [
    "- Coverage: a town in the Area served list is covered. check_service_area only for an unlisted town or an unclear address.",
    "- No times can be offered on this call (see Open times below): there is nothing to check or book.",
    "- save_intake once, together with your goodbye line. Never mention saving.",
]
NO_TIMES = "None can be offered on this call. Once the address is covered, ask what day and time suits them, and say the owner will call to confirm it."

# Research 1202 section 2, edits B, C, G, H, I and item 4: whole lines of the server's prompt, matched by their start.
LINE_EDITS = [
    # Tool turns were the worst gaps (1.5-2.2 s): a listed town needs no lookup (as the s2s bot does).
    ("- coverage: check_service_area", "- coverage: covered when their town is in the Area served list; otherwise check_service_area"),
    ("- Never say a price, an open time or whether an address is covered unless a tool returned it", "- Never say a price, an open time or whether an address is covered unless a tool returned it on this call, the Open times below list it, or their town is in the Area served list."),
    ("- problem: what's going on, and where in the home", "- problem: what's going on, and where in the home if they haven't said; never ask for a detail they already gave"),
    ("- Don't open two turns the same way", '- Don\'t open two turns the same way. Never say the same sentence twice in a call. "Oh", "so" and "okay" at most once every few turns, and their name at most twice a call.'),
    ("- A front-desk person talking off the top of their head:", '- A front-desk person talking off the top of their head: contractions, everyday words, short clauses joined with commas. Now and then, not every turn, a small "um" or "hmm," before a thought; never inside a name, number or address, and never when the caller is upset or it\'s an emergency.'),
    ("- Numbers, times and addresses the way people say them", '- Write numbers the normal way (318 Clark Street, 2:30 PM), never digit by digit; say days the way people do ("tomorrow afternoon", "Thursday morning"), never a year, a date like 12/03 or a time zone. No lists.'),
    ("About one turn in four has no question", 'When there\'s nothing left to ask, don\'t make up a question: give the news or the answer and stop. Give a reason only when it helps ("so the owner knows where the job is").'),
    ("- Length follows the moment:", "- Most turns are one breath, under about 15 words; the recap can run to 30. Never pad, never chop a thought."),
]


def examples_on() -> bool:
    # Default off: in the gate the model copied example lines ("who am I talking with", "can the owner reach you on this
    # number", 1-2 a call), and in replays of interrupt2 it asked its next question less often with them (0 of 8 vs 2 of 8).
    return os.getenv("BASELINE_EXAMPLES", "off").strip().lower() in ("1", "on", "true", "yes")


def baseline_prompt(prompt: str, open_times: str | None = None) -> str:
    """The server's pipeline prompt minus the STATE note and the office-lookup lines, with the research's line edits,
    plus the turn rules, the examples and the split safety turn. Lines the server stops sending are simply not found.
    open_times: the prefetched times text, NO_TIMES when there are none to offer, None when unknown (the tool stays)."""
    out = []
    for line in prompt.splitlines():
        if re.match(r"\s*Each turn a STATE note\b", line):
            continue
        if re.match(r"\s*- (?:The office checks|The office takes notes|request_human\b)", line):
            continue
        if line.strip().startswith("- already_said in a result:"):
            line = "- ok=false: don't call that tool again. wrap_up true: nothing new, say goodbye."
        line = line.replace(" or reuse what the STATE note says you've said", "")
        # No get_approved_answer on this bot: its labels would only invite a call to a tool it doesn't have.
        line = re.sub(r"\s*(?:Price labels|Answer topics) for get_approved_answer: [^.]*\.", "", line)
        for start, replacement in LINE_EDITS:
            if line.strip().startswith(start):
                line = replacement
                break
        out.append(line)
        if line.strip() == "# Tools":
            out.extend(TOOL_LINES_NO_TIMES if open_times == NO_TIMES else TOOL_LINES_PREFETCHED if open_times else TOOL_LINES)
    text = "\n".join(out)
    # The safety section becomes the split turn: the warning alone, then the intake.
    text, n = re.subn(r"# Safety\n.*?(?=\n# |\Z)", lambda _m: SAFETY + "\n", text, flags=re.S)
    if not n:
        text += "\n\n" + SAFETY
    # The turn rules (and the examples, when on) go before the Facts (the per-call part stays last).
    rules = TURN_RULES + ("\n\n" + EXAMPLES if examples_on() else "")
    if "\n# Facts" in text:
        text = text.replace("\n# Facts", "\n" + rules + "\n\n# Facts", 1)
    else:
        text += "\n\n" + rules
    if open_times == NO_TIMES:
        text += "\n\n# Open times\n" + NO_TIMES
    elif open_times:
        # Last: it is per call, so the cached prefix ahead of it stays the same across calls.
        text += "\n\n# Open times (already checked this call; offer two as a choice once the address is covered)\n" + open_times
    return text


def open_times_text(result: dict) -> str | None:
    """The prefetched open times as the prompt states them: the spoken summary, then each slot's exact start for
    book_slot (it books only a start the latest check returned)."""
    slots = [s for s in result.get("slots") or [] if isinstance(s, dict) and s.get("start")]
    if result.get("status") != "available" or not slots:
        return None
    starts = "; ".join(str(s["start"]) for s in slots)
    summary = str(result.get("spokenSummary") or "").strip()
    return (f"{summary}\n" if summary else "") + f"slot_start values for book_slot only (never say these): {starts}"


# ---------------------------------------------------------------------------- tools


def _norm_address(text: str) -> str:
    words = re.findall(r"[a-z0-9]+", str(text).lower())
    return " ".join(w for w in words if w not in ("in", "the", "usa", "us"))


def address_checked(address: str, checked: list[str]) -> bool:
    """book_slot's address is one check_service_area ran on (case, punctuation and "in" aside)."""
    want = _norm_address(address)
    return bool(want) and any(want == c or want in c or c in want for c in (_norm_address(a) for a in checked) if c)


def model_view(name: str, result: dict) -> dict:
    """The tool answer as the model sees it: facts only. The area check's message loses the plan's next step."""
    view = {k: result[k] for k in RESULT_KEYS if k in result}
    if name == "check_service_area" and isinstance(view.get("message"), str):
        view["message"] = view["message"].split(" Next,", 1)[0].replace(" Continue intake.", "").strip()
    if name == "book_slot" and view.get("status") == "pending":
        # One callback, said here (Grok B7): the server's reason ("No owner-approved diagnostic fee ...") is not for the caller.
        view["message"] = (
            "Not booked: it's a request. In this one turn, say the owner will call to confirm the time. "
            "That is the callback; never mention a call back again, including in the goodbye."
        )
    return view


def schema_for(tools: list[ToolSpec]) -> ToolsSchema:
    out = []
    for t in tools:
        params = t.parameters or {}
        props = {k: v for k, v in (params.get("properties") or {}).items() if k != "provider_call_id"}
        required = [r for r in params.get("required") or [] if r != "provider_call_id"]
        out.append(FunctionSchema(name=t.name, description=t.description, properties=props, required=required))
    return ToolsSchema(standard_tools=out)


def baseline_tools(start: CallStart) -> list[ToolSpec]:
    """The server's own specs for the three lookups it sends, plus save_intake (its route takes the pipeline token)."""
    by_name = {t.name: t for t in start.tools}
    if "book_slot" in by_name:
        # No fee question: the model has no fee to quote, and asked "are you okay with a small diagnostic fee?" on its
        # own (debug gate run). The handler sends false; the server then leaves a fee-gated time for the owner.
        b = by_name["book_slot"]
        params = dict(b.parameters or {})
        params["properties"] = {k: v for k, v in (params.get("properties") or {}).items() if k != "diagnostic_fee_accepted"}
        params["required"] = [r for r in params.get("required") or [] if r != "diagnostic_fee_accepted"]
        by_name["book_slot"] = ToolSpec(name=b.name, description=b.description, parameters=params, path=b.path)
    return [by_name[n] for n in ("check_service_area", "check_availability", "book_slot") if n in by_name] + [SAVE_INTAKE]


# ---------------------------------------------------------------------------- metrics


@dataclass
class Turn:
    n: int
    eot: float
    call_start: float
    first_token: float | None = None
    first_audio: float | None = None
    tts_ttfb_ms: int | None = None
    tool_name: str | None = None
    tool_ms: int | None = None
    chars: int = 0
    flux_eager: float | None = None
    flux_eot: float | None = None

    def summary(self) -> dict:
        ms = lambda a, b: int(round((b - a) * 1000)) if a is not None and b is not None else None  # noqa: E731
        return {
            "turn": self.n,
            "bot": "baseline",
            "caller_stop_ms": ms(self.call_start, self.eot),
            "llm_first_token_ms": ms(self.eot, self.first_token),
            "first_audio_ms": ms(self.eot, self.first_audio),
            "tts_first_byte_ms": self.tts_ttfb_ms,
            "tool_name": self.tool_name,
            "tool_ms": self.tool_ms,
            "chars_spoken": self.chars,
            # Flux's eager and final end of turn, before Pipecat's commit (B11).
            "flux_eager_before_commit_ms": ms(self.flux_eager, self.eot),
            "flux_eot_before_commit_ms": ms(self.flux_eot, self.eot),
        }


@dataclass
class Metrics:
    started: float = field(default_factory=time.monotonic)
    turns: list[Turn] = field(default_factory=list)
    current: Turn | None = None
    chars: int = 0
    tokens_in: int = 0
    tokens_cached: int = 0
    tokens_out: int = 0
    llm_requests: int = 0
    stt_seconds: float = 0.0
    tool_calls: int = 0

    def turn_ended(self, flux: dict | None = None) -> None:
        self.close()
        now = time.monotonic()
        recent = lambda t: t if t is not None and now - 5.0 <= t <= now else None  # noqa: E731
        flux = flux or {}
        self.current = Turn(
            n=len(self.turns) + 1, eot=now, call_start=self.started,
            flux_eager=recent(flux.get("on_eager_end_of_turn")), flux_eot=recent(flux.get("on_end_of_turn")),
        )

    def close(self) -> None:
        if self.current is not None:
            self.turns.append(self.current)
            logger.info("turn_metrics " + json.dumps(self.current.summary()))
            self.current = None

    def first_token(self) -> None:
        if self.current is not None and self.current.first_token is None:
            self.current.first_token = time.monotonic()

    def first_audio(self) -> None:
        if self.current is not None and self.current.first_audio is None:
            self.current.first_audio = time.monotonic()

    def tool(self, name: str, ms: int) -> None:
        self.tool_calls += 1
        if self.current is not None:
            self.current.tool_name, self.current.tool_ms = name, ms

    def add(self, data: list) -> None:
        from pipecat.metrics.metrics import LLMUsageMetricsData, STTUsageMetricsData, TTFBMetricsData, TTSUsageMetricsData

        for d in data:
            name = (d.processor or "").lower()
            if isinstance(d, TTFBMetricsData) and d.value and "tts" in name:
                if self.current is not None and self.current.tts_ttfb_ms is None:
                    self.current.tts_ttfb_ms = int(round(d.value * 1000))
            elif isinstance(d, TTSUsageMetricsData):
                self.chars += int(d.value)
                if self.current is not None:
                    self.current.chars += int(d.value)
            elif isinstance(d, LLMUsageMetricsData):
                self.llm_requests += 1
                self.tokens_in += int(d.value.prompt_tokens or 0)
                self.tokens_cached += int(getattr(d.value, "cache_read_input_tokens", None) or 0)
                self.tokens_out += int(d.value.completion_tokens or 0)
            elif isinstance(d, STTUsageMetricsData):
                self.stt_seconds += float(d.value.audio_seconds or 0)

    def log_totals(self, duration_s: float) -> None:
        self.close()
        logger.info(
            "call_metrics "
            + json.dumps(
                {
                    "bot": "baseline",
                    "duration_s": round(duration_s, 1),
                    "turns": len(self.turns),
                    "tool_calls": self.tool_calls,
                    "chars_spoken": self.chars,
                    "stt_seconds": round(self.stt_seconds, 1),
                    "llm_requests": self.llm_requests,
                    "llm_tokens_in": self.tokens_in,
                    "llm_tokens_cached": self.tokens_cached,
                    "llm_tokens_out": self.tokens_out,
                }
            )
        )


# Research 1202 section 3: "mm-hmm" and "okay" over Otto, or between the caller's turn and Otto's reply, take no turn.
BACKCHANNEL = {
    "ok", "okay", "k", "yeah", "yep", "yup", "uh-huh", "uhhuh", "uh", "huh", "mm-hmm", "mmhmm", "mhmm", "mhm", "mm", "hmm", "hm",
    "right", "sure", "gotcha", "got", "it", "alright", "all", "cool", "great", "perfect", "thanks", "thank", "you", "bye", "goodbye", "too",
}
STOP_WORDS = {"wait", "stop", "no", "nope", "hold", "hang", "actually", "sorry", "hello"}


def backchannel_gate_on() -> bool:
    # Default off: in the gate's interrupt2 call with it on, every reply after the first barge-in stopped after one
    # word (gate run 13:36, cause not found yet; start_mode ALL keeps a strategy's stale start decision).
    return os.getenv("BASELINE_BACKCHANNEL_GATE", "off").strip().lower() in ("1", "on", "true", "yes")


def _backchannel_gate():
    from pipecat.frames.frames import TranscriptionFrame
    from pipecat.turns.user_start import MinWordsUserTurnStartStrategy

    class BackchannelGate(MinWordsUserTurnStartStrategy):
        """While Otto talks, or in the few seconds between the caller's turn and Otto's reply, acknowledgements alone
        start nothing; "wait", "no", "hold on" start a turn at once; anything else needs 2 words while Otto talks, 1
        otherwise. Runs beside Flux's own start (start_mode ALL): a turn needs both."""

        def __init__(self, min_words: int = 2, hold_s: float = 4.0):
            super().__init__(min_words=min_words)
            self._hold_s = hold_s
            self._awaiting_since: float | None = None

        async def handle_user_turn_stopped(self):
            self._awaiting_since = time.monotonic()

        async def process_frame(self, frame):
            if isinstance(frame, BotStartedSpeakingFrame):
                self._awaiting_since = None
            return await super().process_frame(frame)

        async def _handle_transcription(self, frame):  # private in pipecat 1.17.0 (pinned in uv.lock)
            words = [w.strip(".,!?").lower() for w in frame.text.split()]
            awaiting = self._awaiting_since is not None and time.monotonic() - self._awaiting_since < self._hold_s
            if self._bot_speaking and any(w in STOP_WORDS for w in words):
                await self.report_user_turn_started()
                return
            if (self._bot_speaking or awaiting) and words and all(w in BACKCHANNEL for w in words):
                if isinstance(frame, TranscriptionFrame):
                    logger.info(f"backchannel kept the floor ({len(words)} words)")
                await self.trigger_reset_aggregation()
                return
            await super()._handle_transcription(frame)

    return BackchannelGate()


def user_params(settings: Settings) -> LLMUserAggregatorParams:
    if not backchannel_gate_on():
        return LLMUserAggregatorParams(user_idle_timeout=settings.silence_reprompt_s)
    from pipecat.turns.user_stop import EagerUserTurnStopStrategy
    from pipecat.turns.user_turn_strategies import MergeMode, StrategyMode, UserTurnStrategies, UserTurnStrategiesParams

    return LLMUserAggregatorParams(
        user_idle_timeout=settings.silence_reprompt_s,
        user_turn_strategies=UserTurnStrategies(start=[_backchannel_gate()], stop=[EagerUserTurnStopStrategy()]),
        user_turn_strategies_params=UserTurnStrategiesParams(
            start_merge_mode=MergeMode.EXTEND,  # keep Flux's StartOfTurn starter, add the gate
            stop_merge_mode=MergeMode.REPLACE,  # the eager stop Flux recommends, without loading Smart Turn
            start_mode=StrategyMode.ALL,  # a turn needs Flux's StartOfTurn and the gate
        ),
    )


class InTap(FrameProcessor):
    """Right after the transport's input: when the caller's audio last carried voice, on the server's clock. At Flux's
    EndOfTurn the gap since then is Flux's own end-of-turn time, with no network in it (caller_voice_end_ms).
    BASELINE_VOICE_RMS (default 500, about -36 dBFS; a guess for phone audio): RMS by numpy, one 20 ms frame at a time."""

    def __init__(self, events: dict):
        super().__init__()
        import numpy as np

        self._np = np
        self.events = events
        self.voice_rms = _env_float("BASELINE_VOICE_RMS", 500.0, 50.0, 10000.0)

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, InputAudioRawFrame) and frame.audio:
            x = self._np.frombuffer(frame.audio[: len(frame.audio) // 2 * 2], dtype=self._np.int16).astype(self._np.float32)
            if x.size and float(self._np.sqrt(self._np.mean(x * x))) > self.voice_rms:
                self.events["caller_voice"] = time.monotonic()
        await self.push_frame(frame, direction)


# Two deterministic rules on the model's words before the voice (real calls 13/14, gate runs). Not an enforcer: only
# these phrases, nothing else touched.
# 1. Until book_slot returns confirmed, "you're all set", "booked", "confirmed" become the request wording.
CLAIMS = [
    (re.compile(r"\b(?:you're|you are|that's|that is|it's|it is|we're|we are)\s+all set\b", re.I), "the request is in"),
    (re.compile(r"\b(?:you're|you are)\s+set\b", re.I), "the request is in"),
    (re.compile(r"\ball set\b", re.I), "all noted"),
    (re.compile(r"\b(?:you're|you are|it's|it is|that's|that is)\s+(?:all\s+)?(?:booked|confirmed)\b", re.I), "the request is in"),
    (re.compile(r"\b(?:i've|i have|we've|we have)\s+booked\b", re.I), "I've put in the request for"),
    (re.compile(r"(?<!not )(?<!n't )\bbooked\b", re.I), "requested"),
    (re.compile(r"(?<!not )(?<!n't )(?<!un)\bconfirmed\b", re.I), "requested"),
]
# 2. Once Otto has promised the owner's call, a later clause promising it again is left out, to the end of its sentence.
CALLBACK_CLAUSE = re.compile(
    r"(?:,\s*)?(?:\b(?:and|so|then)\s+)?\b(?:the owner|owner|they|he|she|we|{owner})(?:'ll|\s+will|\s+is going to|'s going to|\s+is gonna|'s gonna)\s+"
    r"(?:give you a (?:quick )?call|call|reach|be in touch|get back)",
    re.I,
)
# 3. A phone number is never read out (gate interrupt2: "Is 312-555-0132 the best number to reach you?").
PHONE = re.compile(r"(?<!\d)(?:\+?1[\s.-]*)?\(?\d{3}\)?[\s.-]*\d{3}[\s.-]*\d{4}(?!\d)")
# Words that can start one of those phrases: held until the next word shows whether it does (a token or two).
HOLD_WORDS = {
    "and", "so", "then", "the", "owner", "they", "he", "she", "we", "they'll", "he'll", "she'll", "we'll", "will", "is", "going",
    "to", "gonna", "give", "you", "a", "quick", "be", "in", "get", "you're", "are", "that's", "it's", "it", "we're", "all", "i've",
    "i", "have", "we've", "been", "that", "not", "isn't", "aren't", "wasn't", "hasn't", "haven't",
}


def _bare(word: str) -> str:
    return re.sub(r"[^a-z']", "", word.lower().replace("\u2019", "'"))


class ReplyGuard:
    """The two rules above, on streamed text: whatever could still turn into a claim or a repeated callback is held
    until the next word decides it; the rest goes straight on."""

    def __init__(self, call: "BaselineCall"):
        self.call = call
        self.pending = ""
        self.dropping = False
        # Text was kept before the dropped clause: the clause's closing punctuation is kept for it.
        self.keep_punct = False

    def reset(self) -> None:
        self.pending, self.dropping, self.keep_punct = "", False, False

    def feed(self, text: str) -> str:
        self.pending += text
        words = list(re.finditer(r"\S+\s*", self.pending))
        i = len(words)
        if i and not words[-1].group().endswith((" ", "\n", "\t")):
            i -= 1  # the last word may still be growing
        owner = _bare(getattr(getattr(self.call, "start", None), "owner_name", None) or "")
        while i > 0 and (_bare(words[i - 1].group()) in HOLD_WORDS or (owner and _bare(words[i - 1].group()) == owner) or re.search(r"\d", words[i - 1].group())):
            i -= 1
        cut = words[i].start() if i < len(words) else len(self.pending)
        out, self.pending = self.pending[:cut], self.pending[cut:]
        return self._clean(out)

    def flush(self) -> str:
        out, self.pending = self.pending, ""
        cleaned = self._clean(out)
        self.dropping = False
        return cleaned

    def _clean(self, text: str) -> str:
        if not text:
            return text
        if self.dropping:
            end = re.search(r"[,.!?]", text)
            if not end:
                return ""
            text = (end.group() if self.keep_punct else "") + (text[end.end():] if self.keep_punct else text[end.end():].lstrip())
            self.dropping = self.keep_punct = False
        if getattr(self.call, "callback_said", False):
            owner = re.escape(getattr(getattr(self.call, "start", None), "owner_name", None) or "the owner")
            pattern = re.compile(CALLBACK_CLAUSE.pattern.replace("{owner}", owner), re.I)
            m = pattern.search(text)
            if m:
                # Out to the end of its clause: "Alright, Sam, the owner will call to confirm. Take care!" ->
                # "Alright, Sam. Take care!"
                end = re.search(r"[,.!?]", text[m.end():])
                head = text[: m.start()].rstrip(" ,")
                keep = bool(head) and not head.endswith((".", "!", "?"))
                if end:
                    tail = text[m.end() + end.end():]
                    text = head + (end.group() + tail if keep else (" " + tail.lstrip() if head else tail.lstrip()))
                else:
                    self.dropping, self.keep_punct = True, keep
                    text = head
                logger.info("repeated callback left out")
        if PHONE.search(text):
            text = PHONE.sub("the number you're calling from", text)
            logger.info("phone number left unsaid")
        if not getattr(self.call, "booking_confirmed", False):
            for pattern, repl in CLAIMS:
                text = pattern.sub(lambda m, r=repl: r[0].upper() + r[1:] if m.group(0)[0].isupper() else r, text)
        return text


class GuardTap(FrameProcessor):
    """Between the model and the voice: the reply guard on every text frame."""

    def __init__(self, call: "BaselineCall"):
        super().__init__()
        self.guard = ReplyGuard(call)

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, LLMFullResponseStartFrame) or isinstance(frame, InterruptionFrame):
            self.guard.reset()
        elif isinstance(frame, LLMTextFrame) and direction == FrameDirection.DOWNSTREAM:
            frame.text = self.guard.feed(frame.text)
            if frame.text:
                await self.push_frame(frame, direction)
            return
        elif isinstance(frame, LLMFullResponseEndFrame):
            rest = self.guard.flush()
            if rest:
                await self.push_frame(LLMTextFrame(rest), direction)
        await self.push_frame(frame, direction)


class LlmTap(FrameProcessor):
    """Between the model and the voice: the model's first words of each turn, and whether a response spoke at all."""

    def __init__(self, call: "BaselineCall"):
        super().__init__()
        self.call = call

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, LLMFullResponseStartFrame):
            self.call.spoke_this_response = False
        elif isinstance(frame, LLMTextFrame) and frame.text.strip():
            self.call.spoke_this_response = True
            self.call.metrics.first_token()
        await self.push_frame(frame, direction)


class OutTap(FrameProcessor):
    """After the transport's output: when Otto starts and stops speaking, and the services' metrics."""

    def __init__(self, call: "BaselineCall"):
        super().__init__()
        self.call = call

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, BotStartedSpeakingFrame):
            self.call.bot_speaking = True
            self.call.metrics.first_audio()
        elif isinstance(frame, BotStoppedSpeakingFrame):
            self.call.bot_speaking = False
            self.call.bot_stopped_at = time.monotonic()
        elif isinstance(frame, MetricsFrame):
            self.call.metrics.add(frame.data)
        await self.push_frame(frame, direction)


# ---------------------------------------------------------------------------- the call


def _iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + "Z"


class BaselineCall:
    def __init__(self, settings: Settings, api: OttoApi, control: CallControl, call_id: str, from_number: str):
        self.settings = settings
        self.api = api
        self.control = control
        self.call_id = call_id
        self.from_number = from_number
        self.transcript = Transcript()
        self.metrics = Metrics()
        self.start: CallStart | None = None
        self.worker: PipelineWorker | None = None
        self.context: LLMContext | None = None
        self.checked_addresses: list[str] = []
        self.spoke_this_response = False
        self.bot_speaking = False
        self.bot_stopped_at = 0.0
        self.user_speaking = False
        self.ending = False
        self.end_reason: str | None = None
        self.idle_count = 0
        self.callback_said = False
        self.booking_confirmed = False
        # Whether a tool ran since the caller's last line, and whether this turn's empty promise was already nudged.
        self.tool_since_user = False
        self.promise_nudged = False
        self.stub_nudged = False
        self.flux_events: dict[str, float] = {}
        self._posts: asyncio.Queue = asyncio.Queue()
        self._stopped_posting = False
        self._tasks: list[asyncio.Task] = []
        self._hangup: asyncio.Task | None = None

    # -- lines to the Otto server (the gate reads Otto's lines from there) --------------------

    def post(self, role: str, text: str) -> None:
        if text and text.strip():
            self._posts.put_nowait((role, text.strip(), _iso()))

    async def poster(self) -> None:
        while True:
            role, text, at = await self._posts.get()
            try:
                if self._stopped_posting:
                    continue
                answer = await self.api.utterance(self.call_id, role, text, at)
                if answer.not_ours:
                    logger.warning("utterance 409: no more utterance posts for this call")
                    self._stopped_posting = True
                elif answer.capture_stopped and not self.ending:
                    logger.warning("utterance 402/503: the server stopped taking this call")
                    self._tasks.append(asyncio.create_task(self.end_call("capture_stopped", STOPPED_LINE)))
            finally:
                self._posts.task_done()

    # -- tools -------------------------------------------------------------------------------

    def handler(self, spec: ToolSpec):
        async def run(params) -> None:
            self.tool_since_user = True
            args = {k: v for k, v in dict(params.arguments or {}).items() if k != "provider_call_id"}
            if spec.name == "book_slot":
                args["diagnostic_fee_accepted"] = False
            self.transcript.add_tool_call(params.tool_call_id, spec.name, json.dumps(args))
            started = time.monotonic()
            refused = await self.area_guard(args) if spec.name == "book_slot" else None
            if refused is not None:
                result = refused
            else:
                try:
                    result = model_view(spec.name, await self.api.run_tool(spec.path, self.call_id, args))
                except Exception as e:  # noqa: BLE001 - the model must never invent an answer
                    logger.warning(f"tool={spec.name} failed: {type(e).__name__}")
                    result = {"ok": False, "status": "unavailable", "message": "Couldn't reach the office. Don't guess: the owner will call them back."}
                if spec.name == "book_slot" and result.get("status") == "confirmed":
                    self.booking_confirmed = True
                if spec.name == "check_service_area" and args.get("address") and result.get("status") in ("covered", "outside", "unconfigured"):
                    self.checked_addresses.append(str(args["address"]))
            if self.callback_said:
                # Said once a call: every later tool answer reminds the model (item 6).
                result["callback_promised"] = "already told them the owner will call; don't say it again"
            ms = int((time.monotonic() - started) * 1000)
            self.metrics.tool(spec.name, ms)
            logger.info(f"tool={spec.name} ms={ms} status={result.get('status', '-')}")
            self.transcript.add_tool_result(params.tool_call_id, json.dumps(result))
            # A save behind a reply that already spoke needs no second model pass; anything else gets one.
            # save_intake goes with the goodbye (rule 5), so it starts no model pass of its own (Grok B2) -- unless the
            # model sent it with no words at all, when a pass is what keeps the caller from silence.
            follow = not (spec.name == "save_intake" and self.spoke_this_response and not result.get("emergency"))
            await params.result_callback(result, properties=FunctionCallResultProperties(run_llm=follow))

        return run

    async def area_guard(self, args: dict) -> dict | None:
        """book_slot's guard: an address no area check ran on this call is checked here first (the model answers a listed
        town from the prompt, with no lookup). Covered: the booking goes on. Anything else: refused, with the reason."""
        address = str(args.get("address", ""))
        if not self.checks_area or address_checked(address, self.checked_addresses):
            return None
        spec = next((t for t in (self.start.tools if self.start else []) if t.name == "check_service_area"), None)
        if spec is None:
            return None
        try:
            got = await self.api.run_tool(spec.path, self.call_id, {"address": address})
        except Exception as e:  # noqa: BLE001 - the server checks the area on book_slot too
            logger.warning(f"book_slot area guard skipped: {type(e).__name__}")
            return None
        status = got.get("status")
        logger.info(f"book_slot area guard: status={status}")
        if status == "covered":
            self.checked_addresses.append(address)
            return None
        return {
            "ok": False,
            "status": f"area_{status or 'unknown'}",
            "message": "Not booked: that address isn't confirmed in the service area. Ask for the full address with the town, or say the owner will check and call them.",
        }

    @property
    def checks_area(self) -> bool:
        return any(t.name == "check_service_area" for t in (self.start.tools if self.start else []))

    # -- turns, silence, goodbye -------------------------------------------------------------

    async def on_user_line(self, text: str) -> None:
        self.idle_count = 0
        self.tool_since_user = False
        self.promise_nudged = False
        self.stub_nudged = False
        self.metrics.turn_ended(self.flux_events)
        self.transcript.add("user", text)
        self.post("user", text)

    def promised_without_tool(self, text: str) -> bool:
        """The line ends on a promise to check something and no tool ran since the caller spoke (once a turn)."""
        if self.ending or self.promise_nudged or self.tool_since_user:
            return False
        sentences = [x for x in re.split(r"(?<=[.!?])\s+", text.strip()) if x]
        last = sentences[-1] if sentences else ""
        return bool(PROMISE.search(last)) and not last.rstrip().endswith("?")

    async def finish_stub(self) -> None:
        """The model's own reply stopped mid-sentence (not the caller cutting in): it finishes the thought now, once a turn."""
        if self.ending or self.stub_nudged or self.promise_nudged or self.worker is None:
            return
        self.stub_nudged = True
        logger.info("reply stopped mid-sentence: the model finishes it now")
        await self.worker.queue_frame(LLMMessagesAppendFrame(messages=[{"role": "system", "content": STUB_NOTE}], run_llm=True))

    def forget_cut_fragment(self, text: str) -> bool:
        """A reply the caller cut off mid-sentence ("I've got two") leaves the model's context: kept there, the model
        copied it on the next turns and said only "I've got two" eight times running (gate, volunteer). The transcript
        and the server still get what was said."""
        said = text.strip()
        if not said or said[-1] in ".?!" or self.context is None:
            return False
        try:
            msgs = self.context.get_messages()
            for i in range(len(msgs) - 1, -1, -1):
                m = msgs[i]
                if isinstance(m, dict) and m.get("role") == "assistant" and isinstance(m.get("content"), str) and m["content"].strip() == said:
                    del msgs[i]
                    self.context.set_messages(msgs)
                    logger.info(f"cut-off reply left out of the model's context ({len(said.split())} words)")
                    return True
        except Exception as e:  # noqa: BLE001 - the call goes on with it in place
            logger.warning(f"cut-off reply kept: {type(e).__name__}")
        return False

    async def on_assistant_line(self, text: str) -> None:
        if not text.strip():
            return
        self.transcript.add("assistant", text)
        self.post("assistant", text)
        if self.promised_without_tool(text) and self.worker is not None:
            # Straight away, never at the 6 s check-in: the model looks it up or says what happens next.
            self.promise_nudged = True
            logger.info("lookup promised with no tool call: the model is asked again now")
            await self.worker.queue_frame(LLMMessagesAppendFrame(messages=[{"role": "system", "content": PROMISE_NOTE}], run_llm=True))
        if not self.callback_said and any(CALLBACK.search(s) and not s.rstrip().endswith("?") for s in re.split(r"(?<=[.!?])\s+", text)):
            self.callback_said = True
        if GOODBYE.search(text) and not self.ending and (self._hangup is None or self._hangup.done()):
            self._hangup = asyncio.create_task(self._hang_up_after_goodbye())

    async def _hang_up_after_goodbye(self) -> None:
        """Hang up once the goodbye has played and the caller stays quiet; a caller who speaks again keeps the call."""
        try:
            await self.wait_quiet(0.8, timeout=20)
            if not self.user_speaking and not self.ending:
                await self.end_call("agent_goodbye", None)
        except asyncio.CancelledError:
            pass

    def user_started(self) -> None:
        self.user_speaking = True
        self.idle_count = 0
        if self._hangup is not None and not self._hangup.done():
            self._hangup.cancel()

    async def on_idle(self) -> None:
        """One check-in after the silence, then a goodbye; the model words both."""
        if self.ending or self.bot_speaking:
            return
        self.idle_count += 1
        note = (
            "(The caller has gone quiet for a few seconds. In a few words, check they're still there, or ask your last question again.)"
            if self.idle_count == 1
            else "(The caller is still quiet. Say a short goodbye in a few words; don't repeat anything you've already told them.)"
        )
        if self.idle_count <= 2 and self.worker is not None:
            await self.worker.queue_frame(LLMMessagesAppendFrame(messages=[{"role": "system", "content": note}], run_llm=True))

    async def wait_spoken(self, quiet_s: float, timeout: float) -> None:
        """A line was just queued: wait for it to start playing, then for quiet after it (Grok B9)."""
        queued = time.monotonic()
        deadline = queued + timeout
        while time.monotonic() < deadline and not self.bot_speaking and self.bot_stopped_at < queued:
            await asyncio.sleep(0.05)
        await self.wait_quiet(quiet_s, timeout=max(0.0, deadline - time.monotonic()))

    async def wait_quiet(self, quiet_s: float, timeout: float) -> None:
        deadline = time.monotonic() + timeout
        await asyncio.sleep(0.3)
        while time.monotonic() < deadline:
            if not self.bot_speaking and time.monotonic() >= self.bot_stopped_at + quiet_s:
                return
            await asyncio.sleep(0.05)

    async def end_call(self, reason: str, line: str | None) -> None:
        if self.ending or self.worker is None:
            return
        self.ending = True
        self.end_reason = reason
        logger.info(f"ending call reason={reason}")
        if line:
            # Through the voice like any reply: the assistant aggregator records and posts it.
            await self.worker.queue_frame(TTSSpeakFrame(line))
            await self.wait_spoken(0.3, timeout=12)
        await self.control.hang_up(self.call_id)
        await self.worker.queue_frame(EndFrame())

    async def limits(self) -> None:
        assert self.start is not None
        wrap = max(0, self.start.wrap_up_after_seconds)
        await asyncio.sleep(wrap)
        if not self.ending and self.worker is not None:
            note = "(Time is nearly up. Confirm the next step in one short line, then say goodbye.)"
            await self.worker.queue_frame(LLMMessagesAppendFrame(messages=[{"role": "system", "content": note}], run_llm=False))
        await asyncio.sleep(max(0, self.start.max_call_seconds - wrap))
        await self.end_call("max_duration", LIMIT_LINE)

    async def finish(self, duration_s: float) -> None:
        for t in self._tasks + ([self._hangup] if self._hangup else []):
            t.cancel()
        self.metrics.log_totals(duration_s)
        try:
            await asyncio.wait_for(self._posts.join(), timeout=5)
        except TimeoutError:
            logger.warning("utterance posts still queued at the call's end")
        if self.start is not None:
            await self.api.end_call(self.call_id, _iso(), duration_s, self.from_number, self.end_reason or "caller_hangup", self.transcript.messages)


# ---------------------------------------------------------------------------- services


def tts_tokens() -> bool:
    return os.getenv("BASELINE_TTS_TOKENS", "1").strip() not in ("0", "off", "false", "no")


def build_tts(settings: Settings, tts_choice):
    """Cartesia straight at the phone's 8 kHz (Grok B5). BASELINE_TTS_TOKENS=1 (default): stream tokens and let
    Cartesia's own buffer decide when to speak (its recommended mode; Pipecat leaves max_buffer_delay_ms unset then).
    0: Pipecat's sentence mode (sent per sentence, max_buffer_delay_ms 0), the A/B arm."""
    if tts_choice.provider != "cartesia":
        return providers.build_tts(settings, tts_choice)
    from pipecat.services.cartesia.tts import CartesiaTTSService, GenerationConfig
    from pipecat.services.tts_service import TextAggregationMode

    from .config import DEFAULT_CARTESIA_MODEL

    tokens = tts_tokens()
    gen = providers.generation_config(settings)
    logger.info(f"baseline voice: cartesia 8000 Hz, {'token' if tokens else 'sentence'} mode")
    return CartesiaTTSService(
        api_key=settings.cartesia_api_key,
        sample_rate=8000,
        text_aggregation_mode=TextAggregationMode.TOKEN if tokens else TextAggregationMode.SENTENCE,
        settings=CartesiaTTSService.Settings(
            voice=tts_choice.voice,
            model=tts_choice.model or DEFAULT_CARTESIA_MODEL,
            **({"generation_config": GenerationConfig(**gen)} if gen else {}),
        ),
    )


PREFETCH_WAIT_S = 1.0


async def prefetch_times(call: "BaselineCall", tools: list[ToolSpec]) -> str | None:
    """P-A: the open times for the next week, fetched once at call start (the greeting is playing), so the times turn
    needs no lookup. The server records the look, so book_slot accepts its slots. Slow or empty: the tool stays."""
    avail = next((t for t in tools if t.name == "check_availability"), None)
    if avail is None:
        return None
    now = time.time()
    iso = lambda t: time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t))  # noqa: E731
    args = {"window_start": iso(now + 60), "window_end": iso(now + 7 * 86400)}
    started = time.monotonic()
    try:
        got = await asyncio.wait_for(call.api.run_tool(avail.path, call.call_id, args), PREFETCH_WAIT_S)
    except Exception as e:  # noqa: BLE001 - no prefetch: the tool stays
        logger.info(f"open times prefetch skipped: {type(e).__name__}")
        return None
    text = open_times_text(got)
    if text is None and got.get("status") == "pending":
        # No calendar, nothing open this week or times switched off: nothing to look up or book on this call.
        text = NO_TIMES
    logger.info(f"open times prefetch: status={got.get('status', '-')} slots={len(got.get('slots') or [])} ms={int((time.monotonic() - started) * 1000)}")
    if text and text != NO_TIMES:
        call.transcript.add_tool_call("prefetch_times", "check_availability", json.dumps(args))
        call.transcript.add_tool_result("prefetch_times", json.dumps(model_view("check_availability", got)))
    return text


def llm_extra(model: str) -> dict:
    """GLM and Qwen on Telnyx take reasoning_effort "none"; a model with a customer key names its Telnyx secret."""
    extra: dict = {}
    if not model.startswith(("anthropic/", "openai/")):
        extra["reasoning_effort"] = "none"
    ref = os.getenv("LLM_API_KEY_REF", "").strip()
    if ref:
        extra["extra_body"] = {"api_key_ref": ref}
    return extra


def build_llm(settings: Settings, model: str, prompt: str):
    from pipecat.services.openai.llm import OpenAILLMService

    temperature = settings.llm_temperature if settings.llm_temperature is not None else 0.5
    return OpenAILLMService(
        api_key=settings.telnyx_api_key,
        base_url=TELNYX_AI_BASE,
        settings=OpenAILLMService.Settings(model=model, system_instruction=prompt, max_tokens=MAX_TOKENS, temperature=temperature, extra=llm_extra(model)),
    )


async def warm_llm(settings: Settings, llm, prompt: str, tools) -> None:
    try:
        await asyncio.wait_for(providers.warm_llm(settings, llm, prompt, tools if isinstance(tools, ToolsSchema) else None), timeout=6)
    except Exception as e:  # noqa: BLE001 - a warm-up never matters to the call
        logger.info(f"llm warm-up skipped: {type(e).__name__}")


def numerals_on() -> bool:
    return os.getenv("BASELINE_NUMERALS", "off").strip().lower() in ("1", "on", "true", "yes")


def eot_timeout_ms() -> int:
    try:
        value = int(float(os.getenv("BASELINE_EOT_TIMEOUT_MS", "1000")))
    except ValueError:
        value = 1000
    return max(500, min(1200, value))


def build_stt(settings: Settings, events: dict | None = None):
    from pipecat.services.deepgram.flux.stt import DeepgramFluxSTTService

    timeout = eot_timeout_ms()
    logger.info(f"stt=deepgram flux (baseline: eot_threshold {EOT_THRESHOLD}, eot_timeout_ms {timeout}, eager {EAGER_EOT_THRESHOLD}, drafts only)")
    stt = DeepgramFluxSTTService(
        api_key=settings.deepgram_api_key,
        # BASELINE_NUMERALS (default off): real call 12 heard "100 Main Street" as 1100 with numerals on.
        settings=DeepgramFluxSTTService.Settings(eot_threshold=EOT_THRESHOLD, eot_timeout_ms=timeout, eager_eot_threshold=EAGER_EOT_THRESHOLD, numerals=numerals_on()),
        enable_eager_end_of_turn=True,
    )
    # Flux's own turn events, timed (Grok B11): caller audio end -> Flux EOT -> commit -> first audio can be split.
    for event in ("on_start_of_turn", "on_eager_end_of_turn", "on_end_of_turn", "on_turn_resumed"):
        stt.event_handler(event)(_flux_logger(event, events if events is not None else {}))
    return stt


def _flux_logger(event: str, events: dict):
    async def log(_service, *args):
        now = time.monotonic()
        events[event] = now
        voice = events.get("caller_voice")
        since = f" caller_voice_end_ms={int((now - voice) * 1000)}" if voice and event == "on_end_of_turn" else ""
        logger.info(f"flux {event.removeprefix('on_')} mono={now:.3f}{since}")

    return log


async def run_call(websocket: WebSocket, settings: Settings) -> None:
    from .pipeline import greeting_cache, lab_record_for, preconnect_stt

    transport_type, call_data = await parse_telephony_websocket(websocket)
    stream_started = time.monotonic()
    if transport_type != "telnyx":
        logger.warning(f"ws: not a Telnyx stream ({transport_type}); closing")
        await websocket.close()
        return
    call_id = call_data["call_id"] or ""
    from_number = call_data.get("from") or "unknown"
    to_number = call_data.get("to") or ""
    api, control = OttoApi(settings), CallControl(settings)
    call = BaselineCall(settings, api, control, call_id, from_number)
    logger.info("call stream started (bot=baseline)")

    tts_choice = providers.pick_tts(settings)
    model = settings.llm_model or DEFAULT_MODEL
    llm_choice = providers.LLMChoice("telnyx", model)
    voice_key = providers.clip_key(settings, tts_choice)
    cache = greeting_cache(settings)
    greeting = EarlyGreeting(websocket.send_text, stream_started) if settings.early_greeting else None
    pumped = PumpedWebSocket(websocket, greeting, encoding=call_data.get("outbound_encoding") or "PCMU")
    pumped.start()
    if settings.playout_marks:
        await pumped.send_rtt_mark()
    stt = build_stt(settings, call.flux_events)
    if settings.stt_preconnect:
        call._tasks.append(asyncio.create_task(preconnect_stt(stt, stream_started)))
    greeting_job: asyncio.Task | None = None
    if greeting is not None:
        cached = cache.pick(voice_key, to_number)
        if cached:
            greeting_job = asyncio.create_task(greeting.play(*cached, "cached"))
    live = asyncio.create_task(control.is_live_call(call_id))
    starting = asyncio.create_task(api.start_call(call_id, to_number, from_number, _iso()))
    renderer = providers.ack_renderer(settings, tts_choice)
    try:
        if not await live:
            starting.cancel()
            if greeting is not None:
                await greeting.stop("not a live call")
            await websocket.close()
            return
        try:
            call.start = await starting
        except Exception as e:  # noqa: BLE001 - any failure: no conversation
            status = getattr(e, "status", None) if isinstance(e, OttoApiError) else None
            logger.error(f"calls/start failed: {type(e).__name__} {status or ''}")
            if greeting is not None:
                await greeting.stop("call start failed")
            if status == 409:
                await control.hang_up(call_id)
            await websocket.close()
            return
        start = call.start
        if start.call_access == "allowed":
            cache.remember(to_number, start.greeting_variants or [start.greeting])
            # The recordings add-on, or the lab's own recording (LAB_RECORD for a listed shop), as on the full bot.
            if start.record_call or lab_record_for(settings, start.tenant_id):
                call._tasks.append(asyncio.create_task(control.record_start(call_id)))
            if greeting is not None and greeting_job is None:
                cached = cache.pick(voice_key, to_number)
                if cached:
                    greeting_job = asyncio.create_task(greeting.play(*cached, "cached"))
        elif greeting is not None:
            await greeting.stop("call not let in")
        await _run(pumped, settings, call, call_data, stt, model, llm_choice, tts_choice, greeting, greeting_job)
    finally:
        pumped.stop()
        await call.finish(time.monotonic() - stream_started)
        await api.aclose()
        if call.start is not None and call.start.call_access == "allowed":
            asyncio.create_task(cache.render(voice_key, renderer, cache.variants.get(to_number, [])))


async def _run(pumped, settings: Settings, call: BaselineCall, call_data, stt, model: str, llm_choice, tts_choice, greeting, greeting_job) -> None:
    start = call.start
    assert start is not None
    providers.log_choices(tts_choice, llm_choice)
    # Reads Telnyx's mark echoes (the stock serializer drops them): the stream round trip is logged per call.
    serializer = MarkingTelnyxSerializer(
        stream_id=call_data["stream_id"],
        outbound_encoding=call_data.get("outbound_encoding") or "PCMU",
        inbound_encoding="PCMU",
        call_control_id=call.call_id,
        api_key=settings.telnyx_api_key or None,
        params=MarkingTelnyxSerializer.InputParams(audio_in_sample_rate=8000, audio_out_sample_rate=8000, auto_hang_up=False),
    )
    transport = FastAPIWebsocketTransport(
        websocket=pumped,
        params=FastAPIWebsocketParams(audio_in_enabled=True, audio_out_enabled=True, add_wav_header=False, serializer=serializer, audio_out_10ms_chunks=2),
    )
    tools = baseline_tools(start)
    times = await prefetch_times(call, tools)
    if times:
        # Times in hand: no lookup. None to offer: nothing to look up or book either.
        dropped = ("check_availability", "book_slot") if times == NO_TIMES else ("check_availability",)
        tools = [t for t in tools if t.name not in dropped]
    prompt = baseline_prompt(start.prompt, times)
    llm = build_llm(settings, model, prompt)
    for spec in tools:
        # A caller's "okay" over the lookup doesn't throw its answer away (Grok B3).
        llm.register_function(spec.name, call.handler(spec), cancel_on_interruption=False, timeout_secs=15)
    tts = build_tts(settings, tts_choice)
    context = LLMContext(tools=schema_for(tools))
    user_agg, assistant_agg = LLMContextAggregatorPair(context, user_params=user_params(settings))
    logger.info(f"backchannel gate {'on' if backchannel_gate_on() else 'off'}")
    pipeline = Pipeline([transport.input(), InTap(call.flux_events), stt, user_agg, llm, LlmTap(call), GuardTap(call), tts, transport.output(), OutTap(call), assistant_agg])
    worker = PipelineWorker(pipeline, params=PipelineParams(audio_in_sample_rate=8000, audio_out_sample_rate=8000, enable_metrics=True, enable_usage_metrics=True))
    call.worker = worker
    call.context = context
    logger.info(f"baseline: {len(prompt)} prompt chars, tools {', '.join(t.name for t in tools)}")

    @user_agg.event_handler("on_user_turn_started")
    async def _started(_agg, *args):
        call.user_started()

    @user_agg.event_handler("on_user_turn_stopped")
    async def _stopped(_agg, _strategy, message):
        call.user_speaking = False
        await call.on_user_line(message.content or "")

    @user_agg.event_handler("on_user_turn_idle")
    async def _idle(_agg, *args):
        await call.on_idle()

    @assistant_agg.event_handler("on_assistant_turn_stopped")
    async def _assistant(_agg, message):
        text = message.content or ""
        # A reply that stops mid-sentence leaves the context, interrupted or not: Qwen ends 2 of 8 replies mid-sentence
        # on its own ("No worries, bathroom sink it"), then copies the stub, shorter each turn ("And can the", "And").
        cut = call.forget_cut_fragment(text)
        await call.on_assistant_line(text)
        if cut and not message.interrupted:
            await call.finish_stub()

    async def speak_greeting() -> None:
        line = random.choice(start.greeting_variants) if start.greeting_variants else start.greeting
        await worker.queue_frames([TTSSpeakFrame(line)])

    async def greet_after_early() -> None:
        try:
            await asyncio.wait_for(asyncio.shield(greeting_job), timeout=4.0)
        except Exception:  # noqa: BLE001 - the live voice says it instead
            pass
        said = greeting.text if greeting is not None and greeting.started_mono else None
        if not said:
            if greeting is not None and greeting.cut:
                return
            await speak_greeting()
            return
        # The greeting went straight to Telnyx: it is Otto's first line in the context and on the server.
        context.add_message({"role": "assistant", "content": said})
        call.transcript.add("assistant", said)
        call.post("assistant", said)

    @transport.event_handler("on_client_connected")
    async def _connected(_transport, _client):
        call._tasks.append(asyncio.create_task(call.poster()))
        if start.call_access != "allowed":
            line = start.greeting if start.call_access == "forwarding_check" and start.greeting else NOT_LET_IN_LINE
            call._tasks.append(asyncio.create_task(call.end_call(start.call_access, line)))
            return
        call._tasks.append(asyncio.create_task(call.limits()))
        # While the greeting plays: the model's prefix (tools included), the voice's first generation, the shop's words.
        call._tasks.append(asyncio.create_task(warm_llm(settings, llm, prompt, context.tools)))
        call._tasks.append(asyncio.create_task(warm_cartesia(tts)))
        call._tasks.append(asyncio.create_task(send_keyterms(worker, stt, keyterms(start.business_name, start.owner_name, start.prompt))))
        if greeting_job is not None:
            call._tasks.append(asyncio.create_task(greet_after_early()))
        else:
            await speak_greeting()

    @transport.event_handler("on_client_disconnected")
    async def _disconnected(_transport, _client):
        logger.info("call stream closed")
        await runner.cancel()

    runner = WorkerRunner(handle_sigint=False)
    await runner.add_workers(worker)
    await runner.run()
