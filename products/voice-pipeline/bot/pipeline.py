"""One phone call: Telnyx media stream in, the Otto conversation, audio out.

On stream start: /pipeline/calls/start, then the greeting and the conversation
with the server's prompt and tools. Each caller and agent line goes to
/pipeline/calls/utterance; its answer steers the next turn (A1: next_question as
a hint, expects for end-of-turn timing), raises the safety line first, or hangs
up. A local danger-phrase check backs the server up (A5). If the model goes
quiet for 4 s the caller hears a holding line, then a fallback and a hang-up
(A7). On disconnect: /pipeline/calls/ended with the transcript.
"""

from __future__ import annotations

import asyncio
import json
import random
import re
import time
from dataclasses import dataclass, field

from fastapi import WebSocket
from loguru import logger
from pipecat.frames.frames import (
    EndFrame,
    FunctionCallsStartedFrame,
    LLMContextFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMMessagesAppendFrame,
    LLMTextFrame,
    ManuallySwitchServiceFrame,
    OutputTransportMessageUrgentFrame,
    STTUpdateSettingsFrame,
    TTSSpeakFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.service_switcher import ServiceSwitcher, ServiceSwitcherStrategyManual
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.frame_processor import FrameDirection
from pipecat.processors.aggregators.llm_response_universal import (
    LLMContextAggregatorPair,
    LLMUserAggregatorParams,
)
from pipecat.runner.utils import parse_telephony_websocket
from pipecat.transports.websocket.fastapi import FastAPIWebsocketParams, FastAPIWebsocketTransport
from pipecat.turns.user_turn_strategies import UserTurnStrategies
from pipecat.workers.runner import WorkerRunner

from . import providers
from .acks import clip_kinds, library_for
from .config import Settings
from .context_trim import KEEP_TURNS, shape_context
from .goals import REPROMPT_NOTE, Goals, askable_goal, bank_question, call_summary, needs_move, pick_style, state_note, style_block
from .endpointing import endpointing_for
from .metrics import CallMetrics
from .otto_api import CallStart, OttoApi, Transcript, UtteranceAnswer
from .greeting import EarlyGreeting, GreetingCache, PumpedWebSocket
from .playout import MarkingTelnyxSerializer, rtt_mark
from .processors import CallerTap, StyleEnforcer, VoiceOut, caller_asked_question
from .silence_feeder import SilenceFeeder
from .state import CallState
from .style import (
    FactBook,
    PhraseLedger,
    caller_reports_danger,
    clean_text,
    closing_callback,
    emotion_for,
    expects_for_question,
    is_yes_no,
    word_count,
    pick_variant,
    question_from_hint,
)
from .telnyx_call import CallControl
from .tools import RESULT_NOTE, SAID_NOTE, FastReply, register_tools, tools_schema
from .turns import BackchannelAwareStartStrategy, OttoTurnStopStrategy
from .voice_guard import VoiceTap, decide
from .warmup import keyterms, send_keyterms, warm_cartesia
from pipecat.adapters.llm.schemas.tools_schema import ToolsSchema

FORWARDING_CHECK_LINE = "Forwarding check complete. Goodbye."
BLOCKED_LINE = "Sorry, this line can't take another call from your number today. Please call the shop directly. Bye now."
REPROMPT_LINE = "You still there?"
SILENCE_GOODBYE = "Okay, I'll let you go. Call back anytime. Bye now."
LIMIT_GOODBYE = "I've got to let you go now. The shop has your details. Bye now."
SERVER_GOODBYE = "Thanks for calling. The owner will call you back soon. Bye now."
CAPTURE_STOPPED_LINE = "I've got to let you go now. Someone from the shop will call you back. Bye now."
STALL_HOLD_LINE = "Sorry, one sec."
STALL_FALLBACK_LINE = "I'll have the owner call you right back. Bye now."
WRAP_UP_NOTE = "Time is nearly up. Confirm the next step in one short line, then say goodbye."
# The local backstop's instruction when the server's answer is late (A5).
LOCAL_SAFETY_INSTRUCTION = (
    "Tell them to get everyone out of the house now and call 911 from outside, "
    "and that you're letting the shop know right away."
)
SAFETY_BACKSTOP_S = 0.6


def server_goodbye(owner: str | None) -> str:
    """The goodbye this side says itself, with the owner's first name when there is one."""
    return f"Thanks for calling. {closing_callback(owner)} Bye now."


def stall_fallback(owner: str | None) -> str:
    """The line when this side has failed: the reason first, then who calls back."""
    who = owner or "the owner"
    return f"Sorry, I'm having trouble on my end, so I'll have {who} call you right back. Bye now."
GOODBYE_HANGUP_DELAY_S = 2.5
# Voice v8: an eager line's post waits at most this long for Flux's final.
HELD_POST_S = 0.8
from .style import _CALLBACK as _STYLE_CALLBACK  # noqa: E402
DUPLICATE_POST_S = 3.0
SHORT_LINE_WORDS = 2  # a caller line this short waits HELD_POST_S for words right behind it
LOOKUP_WAIT_CAP_S = 3.0
# Voice v7: no audio this long after a turn's release: step in (and again if still nothing).
RELEASE_SILENCE_S = 2.5
RELEASE_SECOND_S = 3.0
EMPTY_REPLY_RECHECK_S = 0.3
# Voice v5: a reply's move is judged this long after it ends: a tool call can start
# just after the text (real call 5 re-asked over a reply whose lookup was starting).
MOVE_CHECK_S = 0.3
# The tools a caller waits on: the only ones the talking model gets (voice v5). Notes
# (save_intake, triage) are the server's, from each line it is sent.
TALK_TOOLS = frozenset({"check_service_area", "check_availability", "book_slot", "get_approved_answer", "request_human"})
_STREETISH = re.compile(r"\b\d+\s+\w+.*\b(?:street|st|avenue|ave|road|rd|drive|dr|lane|ln|boulevard|blvd|court|ct|way|place|pl|circle|terrace|trail|highway)\b", re.I)


_PROBLEM_WORDS = re.compile(
    r"\b(?:leak\w*|drip\w*|broke\w*|burst|clog\w*|backed up|won'?t|not working|stopped|quit|noise|smell\w*|flood\w*|water|heat\w*|"
    r"furnace|boiler|ac|a/?c|toilet|sink|faucet|drain|pipe\w*|outlet|breaker|sparks?|power|cold|hot|running|damage\w*|problem|issue)\b",
    re.I,
)
_JUST_A_NAME = re.compile(r"^\W*(?:(?:it'?s|this is|my name is|i'?m|name'?s)\s+)?[A-Z][a-z'-]+(?:\s+[A-Z][a-z'-]+){0,2}\W*$")


def opener_class(text: str, expects: str | None) -> str:
    """What the caller just did, for the opener (voice v5; fitted in v6): an "Oh"-type
    reaction only for a described problem; a name gets an acknowledgement."""
    words = word_count(text)
    if caller_asked_question(text):
        return "question"
    if is_yes_no(text) or (expects == "yes_no" and words <= 4):
        return "yes_no"
    if _JUST_A_NAME.match(text.strip()) or (expects == "name" and words <= 6):
        return "name"
    if expects == "address" or _STREETISH.search(text):
        return "address"
    if expects == "time":
        return "time"
    if _PROBLEM_WORDS.search(text) and words >= 3:
        return "problem"
    return "ack"


def opener_note(opener: str) -> str:
    return (
        f'You already said "{opener}" out loud: just a small reaction, nothing more. Now say the real reply: '
        "answer them or ask your next question. Don't repeat or comment on that reaction, don't open with another "
        "acknowledgement (okay, oh, got it), and don't contradict it."
    )


def _norm_line(text: str) -> str:
    return " ".join(re.findall(r"[a-z0-9']+", str(text).lower()))


def tools_for_talker(tools: list) -> list:
    """Voice v5: the talking model keeps only the tools the caller waits on (the server
    also sends only those now; this guards an older server)."""
    return [t for t in tools if t.name in TALK_TOOLS]


def _vad(settings: Settings):
    if settings.vad_barge_in_s <= 0:
        return None
    from pipecat.audio.vad.silero import SileroVADAnalyzer
    from pipecat.audio.vad.vad_analyzer import VADParams

    return SileroVADAnalyzer(params=VADParams(start_secs=settings.vad_barge_in_s, stop_secs=0.3))


def _iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + "Z"


_SAYS_GOODBYE = re.compile(r"bye|take care(?!\s+of)|have a good one|have a great day", re.I)


def _says_goodbye(text: str) -> bool:
    # "I'll get the owner set up to take care of that" is not a goodbye (gate, realperson run).
    return bool(_SAYS_GOODBYE.search(text))


@dataclass(eq=False)
class CallSession:
    settings: Settings
    api: OttoApi
    control: CallControl
    call_id: str
    from_number: str
    to_number: str
    state: CallState = field(default_factory=CallState)
    transcript: Transcript = field(default_factory=Transcript)
    metrics: CallMetrics = field(default_factory=CallMetrics)
    start: CallStart | None = None
    worker: PipelineWorker | None = None
    voice_out: VoiceOut | None = None
    tap: CallerTap | None = None
    stt: object | None = None
    _finished: bool = False
    _utterances: asyncio.Queue = field(default_factory=asyncio.Queue)
    _tasks: list[asyncio.Task] = field(default_factory=list)
    _idle_count: int = 0
    _goodbye_task: asyncio.Task | None = None
    _stall_task: asyncio.Task | None = None
    _stalled_once: bool = False
    _endpointing: tuple | None = None
    _prerecorded: list[str] = field(default_factory=list)
    _utterances_stopped: bool = False
    tts_primary: object | None = None
    tts_backup: object | None = None
    voice_tap: object | None = None
    _voice_attempts: int = 0
    _voice_switched: bool = False
    llm: object | None = None
    # PROSODY=on and a voice that reads Cartesia's emotion tags.
    prosody: bool = False
    _says_used: set = field(default_factory=set)
    # The agent asked a question this turn: its own words set expects, not a later hint.
    _asked_expects: bool = False
    # Voice v3: the server's goals, this call's facts and phrases, its style.
    goals: Goals = field(default_factory=Goals)
    facts: FactBook = field(default_factory=FactBook)
    ledger: PhraseLedger = field(default_factory=PhraseLedger)
    style: dict = field(default_factory=dict)
    shaper: object | None = None
    # Lines the service spoke itself after a tool answered, by tool call id (context order).
    spoken_after_tool: dict = field(default_factory=dict)
    _reprompts: int = 0
    _bank_used: set = field(default_factory=set)
    # Replies since the last one without a question (the STATE note's "one in four").
    _asking_streak: int = 0
    assistant_agg: object | None = None
    context: object | None = None
    tools_in_flight: int = 0
    _group_ran: bool = False
    _group_said: set = field(default_factory=set)
    _lookups_said: set = field(default_factory=set)
    _rechecked: bool = False
    # Voice v5: openers (plan per caller turn, played ones by caller line), withdrawn replies.
    acks: object | None = None
    openers_on: bool = False
    _opener_plan: tuple | None = None  # (normalized caller line, opener text, pcm)
    _opener_note: str | None = None
    _openers_used: set = field(default_factory=set)
    _openers_played: dict = field(default_factory=dict)
    _opener_pending: str | None = None
    _withdrawn_line: str | None = None
    # Voice v6 (G2): the server's lookups (context messages by caller line), and requests waiting for them.
    _office_seq: int = 0
    _office_msgs: list = field(default_factory=list)
    _office_tools_turn: dict = field(default_factory=dict)
    _office_addresses: dict = field(default_factory=dict)
    _answer_waits: dict = field(default_factory=dict)
    _answered: set = field(default_factory=set)
    _waiting_lookup: bool = False
    _turn_reply_done: bool = False
    _held_post: tuple | None = None
    _last_user_post: tuple | None = None  # (words, when) of the last caller line posted
    _held_task: asyncio.Task | None = None
    _posted_at: dict = field(default_factory=dict)
    _release_task: asyncio.Task | None = None
    last_release_mono: float = 0.0
    # The style enforcer: fixed lines enter the pipeline just past the model.
    enforcer: object | None = None
    # Voice v6 (G1): the greeting played straight to Telnyx, and the job that plays it.
    early_greeting: object | None = None
    greeting_job: asyncio.Task | None = None
    _drop_next_assistant: bool = False
    _move_task: asyncio.Task | None = None

    @property
    def owner(self) -> str | None:
        return self.start.owner_name if self.start is not None else None

    # -- lines from either side --------------------------------------------------

    async def on_user_line(self, text: str) -> None:
        self._flush_opener()
        self._office_tools_turn = {}
        self._turn_reply_done = False
        self._drop_next_assistant = False
        self.state.lookup_said_this_turn = False
        if self._withdrawn_line is not None and self._replace_user_line(self._withdrawn_line, text):
            # The redo of a withdrawn turn: the full line replaces the partial one.
            pass
        else:
            self.transcript.add("user", text)
        self.facts.add_caller(text)
        self._idle_count = 0
        self._asked_expects = False
        self._reprompts = 0
        self.state.asked_since_caller = False
        if self._goodbye_task and not self._goodbye_task.done():
            self._goodbye_task.cancel()
        if caller_reports_danger(text) and self.state.emergency_level != "life_safety":
            self._tasks.append(asyncio.create_task(self._safety_backstop()))
        # A line the server runs lookups on (an address) goes at once: the model request waits for those
        # lookups, and holding the post for Flux's final added 0.4-0.6 s to address turns (gate, Dec 2).
        held = self._held_post
        if held is not None and len(held[0].split()) <= SHORT_LINE_WORDS:
            # Gate (Dec 2): "Yeah." then "This number is good." 0.2 s later reached the server as two caller
            # turns. A held short line and the words right behind it are one post.
            self._drop_held_post()
            text = f"{held[0]} {text}".strip()
            self._hold_post(text)
            return
        if len(text.split()) <= SHORT_LINE_WORDS and not caller_reports_danger(text):
            self._hold_post(text)
            return
        if self.state.committed_by == "eager" and not caller_reports_danger(text) and not self.lookup_expected(text):
            # Voice v8 (call 11): one caller turn, one /utterance. A line released at the eager
            # end of turn is posted when Flux's own final settles it (or it is withdrawn and
            # the full line posts instead), not once early and again in full.
            self._hold_post(text)
            return
        await self._utterances.put(("user", text, _iso()))

    def _hold_post(self, text: str) -> None:
        self._drop_held_post()
        self._held_post = (text, _iso())
        self._held_task = asyncio.create_task(self._post_held_after(HELD_POST_S))

    async def _post_held_after(self, delay: float) -> None:
        try:
            await asyncio.sleep(delay)
            self.release_held_post()
        except asyncio.CancelledError:
            pass

    def on_final_confirmed(self) -> None:
        """Flux's final settled an eager line: post it, unless it is a short line still waiting for the words
        right behind it (SHORT_LINE_WORDS); that one posts when its hold runs out."""
        if self._held_post is not None and len(self._held_post[0].split()) <= SHORT_LINE_WORDS:
            return
        self.release_held_post()

    def release_held_post(self, text: str | None = None) -> None:
        """Flux's final settled an eager line (or the hold ran out): post it, once."""
        held, self._held_post = self._held_post, None
        if self._held_task and not self._held_task.done() and self._held_task is not asyncio.current_task():
            self._held_task.cancel()
        self._held_task = None
        if held is not None:
            self._utterances.put_nowait(("user", text or held[0], held[1]))

    def _drop_held_post(self) -> None:
        self._held_post = None
        if self._held_task and not self._held_task.done() and self._held_task is not asyncio.current_task():
            self._held_task.cancel()
        self._held_task = None

    def _replace_user_line(self, partial: str, full: str) -> bool:
        for m in reversed(self.transcript.messages):
            if m.get("role") == "user":
                if _norm_line(m.get("content", "")) == _norm_line(partial):
                    m["content"] = full.strip()
                    return True
                return False
        return False

    def _flush_opener(self) -> None:
        """An opener that played with no reply line after it (a tool-only reply): its own line."""
        said, self._opener_pending = self._opener_pending, None
        if said:
            self.transcript.add("assistant", said)
            self._utterances.put_nowait(("assistant", said, _iso()))

    def reply_flags(self) -> dict:
        """Voice v6 (G4): what the next reply may say. The shop's own questions come before
        "anything else?", which is asked once; with nothing booked the close is what happens
        next, never a recap of the caller's details."""
        known = self.goals.known
        gid = str((self.goals.goal or {}).get("id") or "")
        wrapping = gid in ("recap", "goodbye") or self.state.hang_up_after_reply
        snippets = tuple(v for k, v in known.items() if k in ("problem", "name", "address") or k.startswith("answer:"))
        return {
            "anything_else_asked": self.state.anything_else_asked,
            "own_questions_open": any(g.startswith("question_") for g in self.goals.open),
            "no_recap": wrapping and not known.get("booking", "").startswith("confirmed"),
            "known_snippets": snippets,
            # Voice v8 (fix 2): goals the server has filled and no longer lists as open.
            "filled_goals": tuple(g for g in ("name", "callback", "address", "problem") if known.get(g) and g not in self.goals.open),
            # Voice v8 (fix 1): a dropped claim's move: the owner's call-back, with the reason.
            "callback_line": f"{(self.owner or 'The owner')[:1].upper()}{(self.owner or 'The owner')[1:]} will call you to set up the visit.",
        }

    # -- voice v6: the early greeting -------------------------------------------------

    async def play_greeting(self, text: str, pcm: bytes, source: str) -> str | None:
        g = self.early_greeting
        if g is None or g.cut:
            return None
        await g.play(text, pcm, source)
        return text

    async def render_and_play_greeting(self, cache, voice_key: str, renderer) -> str | None:
        """No render for this number yet: render one wording now (the rest after the call)."""
        start = self.start
        if start is None:
            return None
        text = random.choice(start.greeting_variants) if start.greeting_variants else start.greeting
        await cache.render(voice_key, renderer, [text])
        pcm = cache.audio.get((voice_key, text))
        return await self.play_greeting(text, pcm, "rendered") if pcm else None

    def on_greeting_started(self, g) -> None:
        self.state.add_playout(g.started_mono, g.duration_s, g.level_db)
        if g.text:
            self.state.note_bot_line(g.text)

    def on_greeting_stopped(self, g) -> None:
        self.state.playout_until_mono = time.monotonic()

    async def on_withdraw(self) -> None:
        """Voice v5: the caller went on right after an early release. The reply stops
        (the start strategy interrupts), never enters the context, transcript or
        server, and the caller's full line replaces the partial one."""
        s = self.state
        self._withdrawn_line = s.eager_release_text
        self._drop_held_post()
        self._drop_next_assistant = True
        self._opener_pending = None
        self.metrics.withdrawn()
        s.goodbye_said = s.goodbye_before_release
        s.asked_since_caller = False
        # G7: a question in the withdrawn reply was never heard: what the caller answers is
        # still what they were answering when the turn began.
        self._asked_expects = False
        if s.turn_expects:
            await self.set_expects(s.turn_expects)
        if self._goodbye_task and not self._goodbye_task.done():
            self._goodbye_task.cancel()
        if self._move_task and not self._move_task.done():
            self._move_task.cancel()

    async def on_line_extended(self, partial: str, full: str) -> None:
        """A silence-committed line turned out longer: the full line replaces it in the
        transcript and the model's context, goes to the server once, and gets the
        danger check ("I smell" -> "I smell gas")."""
        for m in reversed(self.transcript.messages):
            if m.get("role") == "user" and m.get("content") == partial.strip():
                m["content"] = full.strip()
                break
        else:
            self.transcript.add("user", full)
        if self.context is not None:
            try:
                msgs = self.context.get_messages()
                for m in reversed(msgs):
                    if isinstance(m, dict) and m.get("role") == "user" and str(m.get("content", "")).strip() == partial.strip():
                        m["content"] = full
                        break
                self.context.set_messages(msgs)
            except Exception as e:  # noqa: BLE001 - the transcript and server still get it
                logger.warning(f"context line replace skipped: {type(e).__name__}")
        self.facts.add_caller(full)
        if caller_reports_danger(full) and self.state.emergency_level != "life_safety":
            self._tasks.append(asyncio.create_task(self._safety_backstop()))
        if self._held_post is not None:
            # The held early line was never posted: the full one goes instead, once.
            self.release_held_post(full)
            return
        await self._utterances.put(("user", full, _iso()))

    def before_tool(self) -> None:
        """Record what the model said before a tool call ("one sec") ahead of the
        tool call itself, so the transcript reads in the order the caller heard it."""
        said = clean_text(self.state.model_text_raw)
        if said:
            self.transcript.add("assistant", said)
            self._prerecorded.append(said)

    async def on_assistant_line(self, text: str, interrupted: bool) -> None:
        if self._drop_next_assistant:
            # The withdrawn reply (voice v5): never in the transcript or on the server.
            self._drop_next_assistant = False
            return
        if not text.strip():
            return
        opener, self._opener_pending = self._opener_pending, None
        if opener and not _norm_line(text).startswith(_norm_line(opener)):
            text = f"{opener} {text}"
        text = self._drop_prerecorded(text)
        if not text:
            return
        self.state.note_bot_line(text)
        self.transcript.add("assistant", text)
        await self._utterances.put(("assistant", text, _iso()))
        if self.state.hang_up_after_reply and not self.state.ending:
            self._goodbye_task = asyncio.create_task(self._hang_up_after_goodbye(quiet_s=0.4, reason="server_hang_up"))
        elif not interrupted and _says_goodbye(text) and not self.state.ending:
            self._goodbye_task = asyncio.create_task(self._hang_up_after_goodbye())

    def _drop_prerecorded(self, text: str) -> str:
        """The assistant turn repeats lines already recorded before a tool call: drop them."""
        for said in list(self._prerecorded):
            words = said.split()
            head = " ".join(words[: min(3, len(words))]).lower().strip(".,!?")
            if text.lower().startswith(head):
                self._prerecorded.remove(said)
                rest = text.split()[len(words):]
                text = " ".join(rest)
        return text.strip()

    async def _utterance_worker(self) -> None:
        while True:
            role, text, at = await self._utterances.get()
            if self._utterances_stopped:
                continue
            if role == "user":
                key = _norm_line(text)
                last = self._last_user_post
                # Gate (Dec 2): one caller turn reached the server twice, 0.8 s apart (the eager line and its
                # held copy). The same words again with no reply between them, within DUPLICATE_POST_S, are one turn.
                if last and last[0] == key and time.monotonic() - last[1] < DUPLICATE_POST_S:
                    logger.info("caller line already posted: duplicate dropped")
                    continue
                self._last_user_post = (key, time.monotonic())
                self._posted_at[key] = time.monotonic()
            else:
                self._last_user_post = None
            answer = await self.api.utterance(self.call_id, role, text, at)
            try:
                await self.act_on(answer)
            finally:
                if role == "user":
                    # Voice v6 (G2): a model request held for this line's lookups goes on now.
                    key = _norm_line(text)
                    self._answered.add(key)
                    fut = self._answer_waits.pop(key, None)
                    if fut is not None and not fut.done():
                        fut.set_result(True)

    async def _safety_backstop(self) -> None:
        """A5: the caller said gas, smoke, CO or fire. If the server hasn't raised the
        emergency within SAFETY_BACKSTOP_S, raise it here. The server still owns the alert."""
        await asyncio.sleep(SAFETY_BACKSTOP_S)
        if self.state.emergency_level not in ("life_safety", "local_backstop"):
            logger.info("safety backstop: server answer late, speaking the safety line")
            await self.raise_emergency("local_backstop", LOCAL_SAFETY_INSTRUCTION)

    async def raise_emergency(self, severity: str | None, instruction: str) -> None:
        # Once per level: an urgent answer may be followed by life_safety, never the reverse.
        rank = {"urgent": 1, "local_backstop": 2, "life_safety": 3}
        if self.state.emergency_active and rank.get(severity or "", 0) <= rank.get(self.state.emergency_level or "", 0):
            return
        self.state.emergency_level = severity
        self.state.emergency_active = True
        self.state.emergency_instruction = instruction
        self.state.emergency_reply_exempt = True
        logger.info(f"emergency severity={severity}: interrupting to speak the safety line first")
        note = {"role": "system", "content": f"EMERGENCY. Say this first, plainly and briefly: {instruction}"}
        if self.tap is not None:
            await self.tap.broadcast_interruption()
            await self.tap.push_frame(LLMMessagesAppendFrame(messages=[note], run_llm=True))

    async def act_on(self, answer: UtteranceAnswer) -> None:
        if answer.not_ours:
            logger.warning("utterance 409: no more utterance posts for this call")
            self._utterances_stopped = True
            return
        if answer.capture_stopped:
            logger.warning("utterance 402/503: server stopped capturing, wrapping up")
            asyncio.create_task(self.end_call("capture_stopped", CAPTURE_STOPPED_LINE))
            return
        if answer.emergency_instruction:
            await self.raise_emergency(answer.emergency_severity, answer.emergency_instruction)
            return
        if answer.hang_up:
            if self.state.goodbye_said:
                # T6: the goodbye was already said: no second one, just hang up after it plays.
                self.state.hang_up_after_reply = True
                if self._goodbye_task is None or self._goodbye_task.done():
                    self._goodbye_task = asyncio.create_task(self._hang_up_after_goodbye(quiet_s=0.4, reason="server_hang_up"))
                return
            # The goodbye is in next_question: the model says it, then the call ends.
            if answer.next_question and self.tap is not None:
                self.state.hang_up_after_reply = True
                said = self.callback_said
                who = self.owner or "the owner"
                next_step = "" if said else f" say in your own words what happens next and why ({who} gets the details now and will call),"
                note = {
                    "role": "system",
                    "content": (
                        f"The call is ending. Say the whole goodbye now, in one breath: thank them,{next_step} and say bye. "
                        + ("The callback was already promised: don't repeat it. " if said else "")
                        + "Ask nothing."
                    ),
                }
                await self.tap.push_frame(LLMMessagesAppendFrame(messages=[note], run_llm=True))
                asyncio.create_task(self._hang_up_backstop())
            else:
                await self.end_call("server_hang_up", server_goodbye(self.owner))
            return
        if answer.lookups:
            await self.apply_lookups(answer.lookups)
        await self.steer({**answer.goals, **({"next_question": answer.next_question} if answer.next_question else {})}, answer.expects)

    # -- voice v6 (G2): the server's own lookups ------------------------------------------

    async def apply_lookups(self, lookups: list[dict]) -> None:
        """Lookups the server ran on the caller's line (the area on the heard address, then
        open times): the say line is spoken at once (the fast path), and the result goes in
        the model's context as a finished tool call, so the model makes no tool round."""
        user_key = _norm_line(self.state.last_user_text)
        for lookup in lookups:
            name, result, args = str(lookup["tool"]), dict(lookup["result"]), dict(lookup.get("arguments") or {})
            self._office_seq += 1
            tcid = f"office_{self._office_seq}"
            self.transcript.add_tool_call(tcid, name, json.dumps(args))
            self.transcript.add_tool_result(tcid, json.dumps(result))
            self.facts.add_tool(name, result)
            await self.steer(result, result.get("expects"))
            self._office_tools_turn[name] = result
            if name == "check_service_area" and args.get("address"):
                self._office_addresses[_norm_line(str(args["address"]))] = result
            fast = self.fast_reply(result)
            said_key = (name, str(result.get("status")), json.dumps(result.get("slots") or result.get("windows") or [], sort_keys=True, default=str))
            if fast is not None and said_key in self._lookups_said:
                fast = None  # the same answer is said once a call
            if fast is not None:
                self._lookups_said.add(said_key)
            payload = {**result, "already_said": fast.spoken, "note_for_assistant": SAID_NOTE} if fast else {**result, "note_for_assistant": RESULT_NOTE}
            call = {"role": "assistant", "content": None, "tool_calls": [{"id": tcid, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]}
            self._office_msgs.append((user_key, tcid, [call, {"role": "tool", "tool_call_id": tcid, "content": json.dumps(payload)}]))
            logger.info(f"office lookup: tool={name} status={result.get('status', '-')} said={'yes' if fast else 'no'}")
            if fast is not None:
                await self.speak_fast(fast, tcid)
        if not self._waiting_lookup and self._turn_reply_done and not self.tools_in_flight and self.assistant_agg is not None and not self.state.ending and not self.state.user_turn_open:
            # The model already answered this line without the result: it carries on from the say line.
            await self.assistant_agg.push_context_frame(FrameDirection.UPSTREAM)

    def office_result(self, name: str, args: dict) -> dict | None:
        """A lookup the model asks for that the server already ran (same caller turn, or the
        same address): its answer, without a second lookup or a second say line."""
        if name == "check_service_area" and args.get("address"):
            hit = self._office_addresses.get(_norm_line(str(args["address"])))
            if hit is not None:
                return hit
        return self._office_tools_turn.get(name)

    def lookup_expected(self, caller_line: str) -> bool:
        """This line gives an address and the area isn't known yet: the server is checking it."""
        if self.goals.known.get("coverage") or self.state.emergency_active:
            return False
        gid = str((self.goals.goal or {}).get("id") or "")
        return self.state.turn_expects == "address" or gid in ("address", "area") or bool(_STREETISH.search(caller_line))

    async def prepare(self, context) -> None:
        """Before a model request for a caller's line that gives an address: wait (up to
        LOOKUP_WAIT_S) for the server's answer to that line, so its lookups are in this
        request and the model needs no tool round; then shape it as always."""
        try:
            msgs = context.get_messages()
            last = msgs[-1] if msgs else None
            if isinstance(last, dict) and last.get("role") == "user" and self.settings.lookup_wait_s > 0:
                text = str(last.get("content") or "")
                key = _norm_line(text)
                if key and key not in self._answered and self.lookup_expected(text):
                    fut = self._answer_waits.get(key)
                    if fut is None:
                        fut = asyncio.get_running_loop().create_future()
                        self._answer_waits[key] = fut
                    self._waiting_lookup = True
                    started = time.monotonic()
                    budget = self.settings.lookup_wait_s
                    try:
                        # Voice v8 (fix 4): the budget runs from the line's post, not from a
                        # speculative request made before the caller had finished (real call 10:
                        # the wait ran out before the line was even sent).
                        while not fut.done():
                            posted = self._posted_at.get(key)
                            limit = posted + budget if posted else started + budget + HELD_POST_S
                            left = min(limit, started + LOOKUP_WAIT_CAP_S) - time.monotonic()
                            if left <= 0:
                                break
                            try:
                                await asyncio.wait_for(asyncio.shield(fut), timeout=min(left, 0.05))
                            except TimeoutError:
                                pass
                        if fut.done():
                            logger.info(f"model request held {int((time.monotonic() - started) * 1000)} ms for the server's lookups")
                        else:
                            logger.info("server's lookups not back in time: the model goes on without them (claims gated)")
                    finally:
                        self._waiting_lookup = False
        except Exception as e:  # noqa: BLE001 - never fail a turn over this
            logger.warning(f"lookup wait skipped: {type(e).__name__}")
        self.shape(context)

    def _place_office_lookups(self, messages: list) -> list:
        if not self._office_msgs:
            return messages
        present = {tc.get("id") for m in messages if isinstance(m, dict) for tc in (m.get("tool_calls") or [])}
        out = list(messages)
        for user_key, tcid, msgs in self._office_msgs:
            if tcid in present:
                continue
            at = next((i for i in range(len(out) - 1, -1, -1) if isinstance(out[i], dict) and out[i].get("role") == "user" and _norm_line(out[i].get("content", "")) == user_key), None)
            if at is None:
                continue
            # After the caller's line and any office lookups already placed after it.
            j = at + 1
            while j < len(out) and isinstance(out[j], dict) and (out[j].get("role") == "tool" or (out[j].get("role") == "assistant" and str((out[j].get("tool_calls") or [{}])[0].get("id", "")).startswith("office_"))):
                j += 1
            out[j:j] = msgs
        return out

    @property
    def callback_said(self) -> bool:
        return bool(getattr(self.shaper, "callback_said", False))

    async def steer(self, answer: dict, expects: str | None) -> None:
        """Voice v3: the server's goals (what is missing, why, what is known) go into
        the next request's STATE note; no server sentence is spoken or appended.
        expects sets the end-of-turn timing (A3)."""
        self.goals.update(answer)
        nq = answer.get("next_question")
        if nq:
            self.state.pending_next_question = nq
        goal_expects = (self.goals.goal or {}).get("expects") if answer.get("goal") else None
        expects = expects or goal_expects
        if expects and not self._asked_expects:
            await self.set_expects(expects)

    async def on_asked(self, expects: str) -> None:
        """The agent just asked a question: what it waits for comes from those words."""
        self._asked_expects = True
        await self.set_expects(expects)

    async def set_expects(self, expects: str) -> None:
        self.state.expects = expects
        ep = endpointing_for(expects)
        self.state.eot_timeout_ms = ep.eot_timeout_ms
        key = (ep.eot_threshold, ep.eot_timeout_ms)
        if key == self._endpointing or self.worker is None or self.stt is None:
            return
        self._endpointing = key
        delta = type(self.stt).Settings(eot_threshold=ep.eot_threshold, eot_timeout_ms=ep.eot_timeout_ms)
        await self.worker.queue_frame(STTUpdateSettingsFrame(delta=delta))
        logger.info(
            f"endpointing expects={expects} eot_threshold={ep.eot_threshold} eot_timeout_ms={ep.eot_timeout_ms} "
            f"eager_eot_threshold={self.settings.flux_eager_eot_threshold}"
        )

    async def on_tool_result(self, name: str, result: dict, ms: int, tool_call_id: str | None = None) -> FastReply | None:
        self.metrics.tool(name, ms)
        if self.tools_in_flight == 0:
            self._group_said = set()  # a result with no group start of its own
        self.tools_in_flight = max(0, self.tools_in_flight - 1)
        self.state.tool_running = self.tools_in_flight > 0
        self.facts.add_tool(name, result)
        await self.steer(result, result.get("expects"))
        fast = self.fast_reply(result)
        said_key = (name, str(result.get("status")), json.dumps(result.get("slots") or result.get("windows") or [], sort_keys=True, default=str))
        if fast is not None and (name in self._group_said or said_key in self._lookups_said):
            # The same lookup with the same answer: its line is said once a call.
            fast = None
        elif fast is not None:
            self._group_said.add(name)
            self._lookups_said.add(said_key)
        if fast is None:
            self.state.tool_result_pending_reply = True
            if self.tools_in_flight == 0:
                # Pipecat runs the model once the group's last result is in: that is
                # the group's one follow-up (no extra run from an earlier fast line).
                self._group_ran = True
            return None
        await self.speak_fast(fast, tool_call_id)
        return fast

    def fast_reply(self, result: dict) -> FastReply | None:
        """The fast path: a result that carries a server-written `say` line is spoken
        as is the moment it arrives (no second model pass to phrase it). With the
        plan's next question it is the whole reply; otherwise the model still adds
        the rest (a next lookup, a goodbye) without repeating it. Only server words
        are spoken here, so a price, time or coverage is never one a tool didn't return."""
        s = self.state
        if not self.settings.fast_say or s.ending or s.emergency_active or s.hang_up_after_reply or s.closing():
            return None
        say = pick_variant(result, self._says_used)
        if not say:
            return None
        # Voice v3: only the server's facts are spoken here, never its question. An
        # older server glued the next question onto the say line: it comes off.
        question = question_from_hint(result.get("next_question"))
        if question and say.rstrip().endswith(question):
            say = say[: -len(question)].rstrip()
        if not say:
            return None
        # The model always follows, in the same breath: the move (a question, the
        # wrap-up a limit or wrap_up asks for, a goodbye) is its, in its own words.
        return FastReply(spoken=clean_text(say), run_llm=True)

    async def speak_fast(self, fast: FastReply, tool_call_id: str | None = None) -> None:
        """The say line, at once. It goes into the model's context as an assistant
        turn right after its tool's result (context_trim.place_spoken), so the model's
        follow-up carries on from it; the voice frame itself stays out of the context
        so it isn't added twice."""
        s = self.state
        s.reply_text_started = True
        s.lookup_said_this_turn = True
        self.metrics.fast_say(time.monotonic())
        text = fast.spoken
        if self.prosody:
            emotion = emotion_for(text)
            if emotion:
                text = f'<emotion value="{emotion}"/>{text}'
        frame = TTSSpeakFrame(text, append_to_context=False)
        if self.llm is not None:
            # From the model's own place in the pipeline, so it follows the hold clip
            # and anything the model already said.
            await self.llm.push_frame(frame)
        elif self.worker is not None:
            await self.worker.queue_frame(frame)
        if tool_call_id:
            self.spoken_after_tool[tool_call_id] = fast.spoken
        self.ledger.note_line(fast.spoken)
        self.transcript.add("assistant", fast.spoken)
        # "the owner will give you a call" is the call-back line too (gate, slowcal): the model must not say it again.
        if self.shaper is not None and (re.search(r"\bcall you\b", fast.spoken, re.I) or _STYLE_CALLBACK.search(fast.spoken)):
            self.shaper.callback_said = True
        await self._utterances.put(("assistant", fast.spoken, _iso()))

    async def run_model_now(self) -> None:
        """The model's turn after a fast-path line starts the moment the tool's result
        is in its context, not after the line has played (Pipecat holds a tool-result
        run while the bot speaks): its words follow the line in the same breath."""
        # One follow-up per group of tool calls (area + availability in one turn):
        # after the group's last result, never one per fast line.
        if self.tools_in_flight > 0 or self._group_ran:
            return
        self._group_ran = True
        if self.assistant_agg is not None and not self.state.ending:
            await self.assistant_agg.push_context_frame(FrameDirection.UPSTREAM)

    def on_tools_started(self, count: int) -> None:
        self.state.last_tool_start_mono = time.monotonic()
        self.metrics.model_tool_call(self.state.last_tool_start_mono)
        self.tools_in_flight = count
        self._group_ran = False
        self._group_said = set()
        self.state.tool_running = True

    # -- what the model is sent, and the move check (voice v3) -------------------

    def state_note_text(self) -> str:
        msgs = [m for m in self.transcript.messages if m.get("content") and m.get("role") in ("user", "assistant")]
        users = [i for i, m in enumerate(msgs) if m["role"] == "user"]
        cutoff = users[-KEEP_TURNS] if len(users) >= KEEP_TURNS else 0
        summary = call_summary([(m["role"], m["content"]) for m in msgs[:cutoff]])
        streak_done = self._asking_streak >= 3
        note = state_note(self.goals, self.ledger.already_said(), summary, self.callback_said, 0 if streak_done else 1)
        flags = self.reply_flags()
        if not self.goals.known.get("calendar") and not self.goals.known.get("booking"):
            # Voice v8 (fix 1c): an absent value is a labelled one the model can't fill.
            note += "\nCalendar: UNKNOWN. Never say whether times are open, free or booked; the owner calls to set the visit."
        if flags["own_questions_open"]:
            note += "\nThe shop's own question comes before any wrap-up or \"anything else?\"."
        if flags["anything_else_asked"]:
            note += "\n\"Anything else?\" was already asked: never again."
        if flags["no_recap"]:
            note += "\nNothing was booked: close with one short line on what happens next and why. No recap of their details."
        return f"{note}\n{self._opener_note}" if self._opener_note else note

    # -- voice v5: openers -----------------------------------------------------------

    def plan_opener(self, caller_line: str) -> str | None:
        """Decide, when the model's request for this caller line is built, whether its
        reply begins with an opener: the model is told in that same request. Never on
        the safety path or the goodbye, never a wording already played this call, and
        at most two caller turns in three."""
        key = _norm_line(caller_line)
        if self._opener_plan is not None and self._opener_plan[0] == key:
            return self._opener_plan[1]
        s = self.state
        plan = None
        if self.openers_on and self.acks is not None and key:
            safe = not (s.emergency_active or s.ending or s.closing() or caller_reports_danger(caller_line))
            # Voice v6 (G3): no two-in-three cap; a wording is still never repeated in a call.
            if safe:
                picked = self.acks.opener(opener_class(caller_line, s.turn_expects or s.expects), self._openers_used)
                if picked:
                    plan = (key, picked[0], picked[1])
        self._opener_plan = plan or (key, None, None)
        return plan[1] if plan else None

    def take_opener(self) -> tuple[str, bytes] | None:
        """VoiceOut, at release + OPENER_WAIT_S with no reply audio: this turn's opener."""
        plan = self._opener_plan
        if not plan or not plan[1] or plan[0] != _norm_line(self.state.last_user_text):
            return None
        _, text, pcm = plan
        self._openers_used.add(text)
        self._openers_played[plan[0]] = text
        self._opener_pending = text
        self.ledger.note_line(text)
        ack, _rest = self.ledger.opening_ack(text)
        if ack and ack not in self.ledger.acks:
            self.ledger.acks.append(ack)
        return text, pcm

    def _place_openers(self, messages: list) -> list:
        """A played opener is the start of its assistant turn in the model's context."""
        if not self._openers_played:
            return messages
        out = list(messages)
        for i, m in enumerate(out[:-1]):
            if not (isinstance(m, dict) and m.get("role") == "user"):
                continue
            opener = self._openers_played.get(_norm_line(m.get("content", "")))
            nxt = out[i + 1]
            if not opener or not isinstance(nxt, dict) or nxt.get("role") != "assistant":
                continue
            content = nxt.get("content")
            if isinstance(content, str) and not _norm_line(content).startswith(_norm_line(opener)):
                out[i + 1] = {**nxt, "content": f"{opener} {content}".strip()}
            elif content is None and nxt.get("tool_calls"):
                out[i + 1] = {**nxt, "content": opener}
        return out

    def _drop_withdrawn(self, messages: list) -> list:
        """The withdrawn reply and the partial caller line it answered leave the context
        once the caller's full line is in (voice v5)."""
        partial = self._withdrawn_line
        if partial is None:
            return messages
        users = [i for i, m in enumerate(messages) if isinstance(m, dict) and m.get("role") == "user"]
        for n, i in enumerate(users[:-1]):
            if _norm_line(messages[i].get("content", "")) == _norm_line(partial) and n == len(users) - 2:
                end = users[n + 1]
                keep = [m for m in messages[i + 1 : end] if not (isinstance(m, dict) and m.get("role") == "assistant" and not m.get("tool_calls"))]
                self._withdrawn_line = None
                return messages[:i] + keep + messages[end:]
        return messages

    def shape(self, context) -> None:
        """Before every model request: the last few turns, the fast-path lines in
        place, one fresh STATE note (context_trim.shape_context); for a caller turn,
        this turn's opener decision goes in that same note."""
        try:
            messages = self._place_office_lookups(self._place_openers(self._drop_withdrawn(context.get_messages())))
            last = messages[-1] if messages else None
            self._opener_note = None
            if isinstance(last, dict) and last.get("role") == "user":
                opener = self.plan_opener(str(last.get("content") or ""))
                self._opener_note = opener_note(opener) if opener else None
            shaped = shape_context(messages, self.spoken_after_tool, lambda _earlier: self.state_note_text())
            self._opener_note = None
            context.set_messages(shaped)
        except Exception as e:  # noqa: BLE001 - never fail a turn over this
            logger.warning(f"context shaping skipped: {type(e).__name__}")

    async def _recheck_move(self, asked: bool, made_move: bool, spoken: str, ended: float) -> None:
        await asyncio.sleep(MOVE_CHECK_S)
        s = self.state
        if s.tool_running or self.tools_in_flight or s.last_tool_start_mono >= ended - 0.05 or s.response_has_tool_call:
            return
        self._rechecked = True
        try:
            await self.on_reply_done(asked, made_move, spoken)
        finally:
            self._rechecked = False

    async def _recheck_empty(self, asked: bool, made_move: bool) -> None:
        await asyncio.sleep(EMPTY_REPLY_RECHECK_S)
        s = self.state
        if s.tool_running or self.tools_in_flight or s.response_has_tool_call or s.reply_text_started:
            return
        self._rechecked = True
        try:
            await self.on_reply_done(asked, made_move, "")
        finally:
            self._rechecked = False

    async def on_reply_done(self, asked: bool, made_move: bool, spoken: str) -> None:
        """A reply ended. A reply that reacted but moved nothing on, with a goal still
        open, gets one more model pass ("you reacted but didn't move"); if that one
        also doesn't move, a question from a small varied bank. Never silence."""
        s = self.state
        self._turn_reply_done = True
        if spoken and not getattr(self, "_rechecked", False):
            self._asking_streak = self._asking_streak + 1 if asked else 0
        if not spoken.strip() and not getattr(self, "_rechecked", False):
            # An empty reply may be a tool call whose start arrives just after the end of
            # its text: look again shortly (in the background) before repairing it; a
            # bank question once landed on top of the model's own follow-up.
            self._tasks.append(asyncio.create_task(self._recheck_empty(asked, made_move)))
            return
        if s.asked_since_caller or s.user_turn_open or s.caller_speaking or s.goodbye_said:
            # A question this turn already went out, or the caller has the floor: never another.
            return
        if not needs_move(made_move, s.response_has_tool_call, s.last_user_text, self.goals, s.closing() or s.emergency_active, spoken, news=s.lookup_said_this_turn):
            return
        if not getattr(self, "_rechecked", False):
            # Voice v5: judged a moment later, so a tool call starting right after the
            # text counts (real call 5, 07:31:48: a re-ask over a lookup already running).
            if self._move_task and not self._move_task.done():
                self._move_task.cancel()
            self._move_task = asyncio.create_task(self._recheck_move(asked, made_move, spoken, time.monotonic()))
            self._tasks.append(self._move_task)
            return
        if self._reprompts == 0 and self.tap is not None:
            self._reprompts = 1
            logger.info("reply made no move: asking the model once more")
            await self.tap.push_frame(LLMMessagesAppendFrame(messages=[{"role": "system", "content": REPROMPT_NOTE}], run_llm=True))
            return
        if self._reprompts == 1 and self.worker is not None:
            self._reprompts = 2
            q = bank_question(self.goals, self._bank_used)
            logger.info("reply made no move twice: a question from the bank")
            self.ledger.note_line(q)
            await self.say_now(q)
            await self.on_asked(expects_for_question(q))

    async def say_now(self, text: str) -> None:
        """A fixed line to the voice from just past the model (voice v7): a model request
        that hangs holds every frame queued behind it, the holding line included."""
        frame = TTSSpeakFrame(text)
        if self.enforcer is not None:
            await self.enforcer.push_frame(frame)
        elif self.worker is not None:
            await self.worker.queue_frames([frame])

    # -- dead air after a release (voice v7) -------------------------------------------

    def on_release(self) -> None:
        """The stop strategy released a turn (any path): watch that the caller hears something."""
        self.last_release_mono = time.monotonic()
        if self._release_task and not self._release_task.done():
            self._release_task.cancel()
        if not self.state.ending:
            self._release_task = asyncio.create_task(self._release_watch(time.monotonic()))

    def _heard_since(self, t: float) -> bool:
        return self.state.last_output_audio_mono > t or self.state.ending

    def _caller_took_floor(self, t: float) -> bool:
        return self.state.user_turn_open and self.state.turn_open_mono > t

    async def _release_watch(self, released: float) -> None:
        """Real call 7: a released reply was held and every safety net waited on a turn end
        that never came: 30 s of silence. Whatever dropped the reply, the caller hears
        something by RELEASE_SILENCE_S + a moment: the stuck turn is ended, a short
        holding clip plays at once, the model runs once more (unless it is still
        answering), and if its words still don't come, a question from the bank."""
        try:
            await asyncio.sleep(RELEASE_SILENCE_S)
            s = self.state
            if self._heard_since(released) or self._caller_took_floor(released):
                return
            if s.closing() or s.goodbye_said or s.emergency_active:
                return  # the goodbye and safety paths have their own backstops
            logger.warning(f"dead air {int(RELEASE_SILENCE_S * 1000)} ms after a release: stepping in")
            self.metrics.dead_air()
            if s.user_turn_open and s.release_reported and self.tap is not None:
                await self.tap.force_stop()
            played = await self.voice_out.play_clip_now("still") if self.voice_out is not None else False
            if not played and self.worker is not None:
                await self.say_now(STALL_HOLD_LINE)
            if not s.model_busy and not s.reply_text_started and self.assistant_agg is not None:
                await asyncio.sleep(0.1)
                if not s.user_turn_open:
                    await self.assistant_agg.push_context_frame(FrameDirection.UPSTREAM)
            await asyncio.sleep(RELEASE_SECOND_S)
            if s.reply_text_started or self._caller_took_floor(released) or s.ending or self.worker is None:
                return
            line = bank_question(self.goals, self._bank_used) if askable_goal(self.goals) else stall_fallback(self.owner)
            logger.warning("still no reply after the model ran again: a line from the bank")
            if line == stall_fallback(self.owner):
                await self.end_call("model_stall", line)
                return
            self.ledger.note_line(line)
            await self.say_now(line)
            await self.on_asked(expects_for_question(line))
        except asyncio.CancelledError:
            pass

    # -- stall watchdog (A7) -------------------------------------------------------

    def on_turn_end(self) -> None:
        if self._stall_task and not self._stall_task.done():
            self._stall_task.cancel()
        if not self.state.ending:
            self._stall_task = asyncio.create_task(self._stall_watch())

    async def _stall_watch(self) -> None:
        limit = self.settings.stall_timeout_s
        try:
            for stage in ("hold", "fallback"):
                waited = 0.0
                while waited < limit:
                    await asyncio.sleep(0.1)
                    # A speculative reply can be released at the very moment the turn
                    # ends, before the turn-end bookkeeping, so audio counts too.
                    replied = self.state.reply_text_started or self.state.bot_playing() or (
                        self.voice_out is not None and self.voice_out.reply_audio_this_turn
                    )
                    if replied or self.state.ending or self.state.user_turn_open:
                        return
                    if not self.state.tool_running:
                        waited += 0.1
                if stage == "hold" and not self._stalled_once:
                    self._stalled_once = True
                    logger.warning("stall: model silent, holding line")
                    assert self.worker is not None
                    await self.say_now(STALL_HOLD_LINE)
                else:
                    logger.error("stall: model still silent, fallback and hang up")
                    await self.end_call("model_stall", stall_fallback(self.owner))
                    return
        except asyncio.CancelledError:
            pass

    # -- dead-voice watchdog ---------------------------------------------------------

    async def _voice_watch(self) -> None:
        try:
            while not self.state.ending:
                await asyncio.sleep(0.1)
                decision = decide(self.state, self._voice_attempts, self._voice_switched)
                if decision.action == "retry":
                    self._voice_attempts = 1
                    logger.warning("voice: no audio for sent text, reconnecting the same voice once")
                    await self._resend(reconnect=self.tts_primary)
                elif decision.action == "switch" and self.tts_backup is None:
                    self._voice_switched = True
                    logger.error("voice: still no audio after a retry and no backup voice: fallback")
                elif decision.action == "switch":
                    self._voice_switched = True
                    logger.error("voice: still no audio after a retry, switching this call to the Telnyx voice")
                    assert self.worker is not None and self.tts_backup is not None
                    await self.worker.queue_frame(ManuallySwitchServiceFrame(service=self.tts_backup))
                    await self._resend(reconnect=None)
                elif decision.action == "fallback":
                    logger.error("voice: no audio reached the caller for 4 s, fallback line and hang up")
                    self.state.voice_pending.clear()
                    await self.end_call("voice_dead", stall_fallback(self.owner), line_timeout=4.0)
                    return
        except asyncio.CancelledError:
            pass

    async def _resend(self, reconnect) -> None:
        """Speak again what the voice never said: clear the stuck context first."""
        pending = list(self.state.voice_pending)
        self.state.voice_pending.clear()
        self.state.voice_error = False
        if self.voice_tap is not None:
            await self.voice_tap.broadcast_interruption()
        if reconnect is not None:
            self.state.voice_error_ignore_until = time.monotonic() + 1.0
            try:
                await reconnect.set_usable(True)
                if hasattr(reconnect, "_disconnect") and hasattr(reconnect, "_connect"):
                    await reconnect._disconnect()
                    await reconnect._connect()
            except Exception as e:  # noqa: BLE001 - the switch is the next step anyway
                logger.warning(f"voice reconnect failed: {type(e).__name__}")
        assert self.worker is not None
        await self.worker.queue_frames([TTSSpeakFrame(text) for text in pending])

    # -- ending --------------------------------------------------------------------

    async def _hang_up_after_goodbye(self, quiet_s: float = GOODBYE_HANGUP_DELAY_S, reason: str = "agent_goodbye") -> None:
        try:
            await self.wait_played(quiet_s=quiet_s, timeout=20)
            if reason == "server_hang_up" or not self.state.user_turn_open:
                await self.end_call(reason, None)
        except asyncio.CancelledError:
            pass

    async def wait_played(self, quiet_s: float, timeout: float) -> None:
        """Until every line given to the voice has been spoken and has finished
        playing on the phone (its playout clock), plus quiet_s."""
        deadline = time.monotonic() + timeout
        await asyncio.sleep(0.2)
        while time.monotonic() < deadline:
            s = self.state
            if not s.voice_pending and not s.bot_speaking and time.monotonic() >= s.playout_until_mono + quiet_s:
                return
            await asyncio.sleep(0.05)
        logger.warning("wait_played timed out")

    async def _hang_up_backstop(self) -> None:
        """hang_up: if the model never says the goodbye, end the call anyway."""
        await asyncio.sleep(10)
        # A long goodbye can still be playing at 10 s: never a second one over it.
        for _ in range(100):
            if self._goodbye_task is not None or self.state.ending:
                return  # the model's goodbye is playing or done; that path hangs up
            if not (self.state.bot_playing() or self.state.bot_speaking or self.state.reply_text_started):
                break
            await asyncio.sleep(0.1)
        if self.state.goodbye_said:
            await self.end_call("server_hang_up", None)
            return
        await self.end_call("server_hang_up", server_goodbye(self.owner))

    async def end_call(self, reason: str, line: str | None, line_timeout: float = 12.0) -> None:
        """Say `line` (if any), wait until it has played, hang up, stop the pipeline."""
        if self.state.ending:
            return
        self.state.ending = True
        self.state.end_reason = reason
        logger.info(f"ending call reason={reason}")
        assert self.worker is not None and self.voice_out is not None
        if line:
            await self.say_now(line)
            await self.wait_played(quiet_s=0.3, timeout=line_timeout)
        await self.control.hang_up(self.call_id)
        await self.worker.queue_frame(EndFrame())

    def reprompt_line(self) -> str:
        """After 6 s of quiet: if we never asked anything, the silence is ours, so ask
        the pending question; "You still there?" only after we did ask."""
        question = bank_question(self.goals, self._bank_used) if askable_goal(self.goals) else question_from_hint(self.state.pending_next_question)
        if not self.state.last_turn_asked and question:
            logger.info("caller silent after a turn with no question: asking the pending question")
            self.state.last_turn_asked = True
            self.state.pending_next_question = None
            return question
        logger.info("caller silent: one re-prompt")
        return REPROMPT_LINE

    async def on_idle(self) -> None:
        if self.state.ending:
            return
        self._idle_count += 1
        if self._idle_count == 1:
            assert self.worker is not None
            await self.say_now(self.reprompt_line())
        else:
            await self.end_call("silence", SILENCE_GOODBYE)

    async def warm_llm(self, prompt: str) -> None:
        """Opens the model's connection while the greeting plays, so the first reply
        doesn't pay for the handshake (the first turn was the slowest on real calls)."""
        try:
            tools = getattr(self.context, "tools", None) if self.context is not None else None
            await asyncio.wait_for(providers.warm_llm(self.settings, self.llm, prompt, tools if isinstance(tools, ToolsSchema) else None), timeout=6)
        except Exception as e:  # noqa: BLE001 - a warm-up never matters to the call
            logger.info(f"llm warm-up skipped: {type(e).__name__}")

    async def _limits(self) -> None:
        assert self.start is not None
        wrap = max(0, self.start.wrap_up_after_seconds)
        hard = max(wrap, self.start.max_call_seconds)
        await asyncio.sleep(wrap)
        if not self.state.ending and self.tap is not None:
            logger.info("call limit: wrap-up note")
            await self.tap.push_frame(LLMMessagesAppendFrame(messages=[{"role": "system", "content": WRAP_UP_NOTE}], run_llm=False))
        await asyncio.sleep(hard - wrap)
        await self.end_call("max_duration", LIMIT_GOODBYE)

    async def finish(self) -> None:
        """Once, after the stream closes: totals and /pipeline/calls/ended."""
        if self._finished:
            return
        self._finished = True
        for t in self._tasks + [self._stall_task, self._goodbye_task, self._release_task]:
            if t is not None:
                t.cancel()
        duration = self.state.elapsed()
        self.metrics.log_totals(duration)
        if self.start is not None:
            await self.api.end_call(
                self.call_id, _iso(), duration, self.from_number, self.state.end_reason or "caller_hangup", self.transcript.messages
            )


ACTIVE_CALLS: set[CallSession] = set()


async def preconnect_stt(stt, stream_started: float) -> None:
    """Voice v7 (item 4): open the recognizer's socket at stream start. When the pipeline
    starts, the service finds it open and keeps it (real call 7: Flux was connected 5.2 s
    after the stream started, so the caller's first words were heard late)."""
    started = time.monotonic()
    try:
        if not hasattr(stt, "_connect_websocket") or not hasattr(stt, "_build_query_string"):
            return
        stt._sample_rate = stt._sample_rate or 8000
        stt._websocket_url = f"{stt._url}?{stt._build_query_string()}"
        await stt._connect_websocket()
        if getattr(stt, "_websocket", None) is not None:
            logger.info(
                f"recognizer socket open {int((time.monotonic() - stream_started) * 1000)} ms after the stream started "
                f"(connect {int((time.monotonic() - started) * 1000)} ms, preconnected)"
            )
    except Exception as e:  # noqa: BLE001 - the pipeline connects it as before
        logger.warning(f"recognizer preconnect skipped: {type(e).__name__}")


def lab_record_for(settings: Settings, tenant_id: str | None) -> bool:
    """G6: the lab's own recording, only with LAB_RECORD=on and only for a listed shop."""
    return bool(settings.lab_record and tenant_id and tenant_id in settings.lab_record_tenant_ids)


GREETINGS: GreetingCache | None = None


def greeting_cache(settings: Settings) -> GreetingCache:
    global GREETINGS
    if GREETINGS is None:
        GREETINGS = GreetingCache(settings.ack_cache_dir)
    return GREETINGS


async def run_call(websocket: WebSocket, settings: Settings) -> None:
    transport_type, call_data = await parse_telephony_websocket(websocket)
    stream_started = time.monotonic()
    if transport_type != "telnyx":
        logger.warning(f"ws: not a Telnyx stream ({transport_type}); closing")
        await websocket.close()
        return
    call_id = call_data["call_id"] or ""
    from_number = call_data.get("from") or "unknown"
    to_number = call_data.get("to") or ""
    api = OttoApi(settings)
    control = CallControl(settings)
    session = CallSession(settings=settings, api=api, control=control, call_id=call_id, from_number=from_number, to_number=to_number)
    session.state.call_id = call_id
    session.state.started_mono = stream_started
    logger.info("call stream started")
    # Voice v6 (G1): one reader of the websocket from now on, and the greeting straight to
    # Telnyx the moment there is one, while the call's services are built.
    tts_choice = providers.pick_tts(settings)
    voice_key = providers.clip_key(settings, tts_choice)
    cache = greeting_cache(settings)
    greeting = EarlyGreeting(websocket.send_text, stream_started) if settings.early_greeting else None
    pumped = PumpedWebSocket(websocket, greeting, encoding=call_data.get("outbound_encoding") or "PCMU")
    pumped.start()
    if settings.playout_marks:
        await pumped.send_rtt_mark()
    # Voice v7 (item 4): the recognizer's socket opens now, not once the pipeline starts.
    stt = providers.build_stt(settings)
    session.stt = stt
    if settings.stt_preconnect:
        session._tasks.append(asyncio.create_task(preconnect_stt(stt, stream_started)))
    session.early_greeting = greeting
    if greeting is not None:
        greeting.on_started = session.on_greeting_started
        greeting.on_stopped = session.on_greeting_stopped
        cached = cache.pick(voice_key, to_number)
        if cached:
            session.greeting_job = asyncio.create_task(session.play_greeting(*cached, "cached"))
    live = asyncio.create_task(control.is_live_call(call_id))
    starting = asyncio.create_task(api.start_call(call_id, to_number, from_number, _iso()))
    if not await live:
        starting.cancel()
        if greeting is not None:
            await greeting.stop("not a live call")
        pumped.stop()
        await websocket.close()
        await api.aclose()
        return
    ACTIVE_CALLS.add(session)
    renderer = providers.ack_renderer(settings, tts_choice)
    try:
        try:
            session.start = await starting
        except Exception as e:  # noqa: BLE001 - any failure: no conversation
            status = getattr(e, "status", None)
            logger.error(f"calls/start failed: {type(e).__name__} {status or ''}")
            if greeting is not None:
                await greeting.stop("call start failed")
            if status == 409:
                # The call belongs to the Telnyx assistant: hang up without speaking.
                await control.hang_up(call_id)
            # Otherwise closing the stream lets the TeXML <Redirect> take the caller to the fallback.
            pumped.stop()
            await websocket.close()
            return
        start = session.start
        if start.call_access != "allowed":
            if greeting is not None:
                await greeting.stop("call not let in")
        else:
            cache.remember(to_number, start.greeting_variants or [start.greeting])
            if greeting is not None and session.greeting_job is None:
                # No render yet for this number: render one now and play it the moment it's ready.
                session.greeting_job = asyncio.create_task(session.render_and_play_greeting(cache, voice_key, renderer))
        # The recordings add-on (server PR #160): the server says record this call; the lab switch still works.
        if start.record_call or lab_record_for(settings, start.tenant_id):
            session._tasks.append(asyncio.create_task(control.record_start(call_id)))
        await _run_pipeline(pumped, settings, session, call_data)
    finally:
        ACTIVE_CALLS.discard(session)
        pumped.stop()
        await session.finish()
        await api.aclose()
        if session.start is not None and session.start.call_access == "allowed":
            # After each call: this number's wordings rendered for the next one.
            asyncio.create_task(cache.render(voice_key, renderer, cache.variants.get(to_number, [])))


def wire_call(
    session: "CallSession",
    settings: Settings,
    *,
    stt,
    llm,
    voice,
    acks,
    input_proc,
    output_proc,
    laughter: bool = False,
    websocket=None,
    serializer=None,
):
    """The call's processors and their hooks, from the caller's audio to the assistant
    aggregator: the production wiring, and the one the pipeline-level tests drive with
    fake services (voice v7)."""
    start = session.start
    assert start is not None
    state = session.state
    tts_choice_cartesia = laughter
    # Voice v5: the talking model gets only the tools the caller waits on; the server takes the notes.
    talk_tools = tools_for_talker(start.tools)
    if len(talk_tools) != len(start.tools):
        logger.info(f"talking model tools: {', '.join(t.name for t in talk_tools) or 'none'} (notes are the server's)")
    context = LLMContext(tools=tools_schema(talk_tools)) if talk_tools else LLMContext()
    user_agg, assistant_agg = LLMContextAggregatorPair(
        context,
        user_params=LLMUserAggregatorParams(
            user_turn_strategies=UserTurnStrategies(
                start=[BackchannelAwareStartStrategy(state, confirm_s=settings.barge_confirm_s, withdraw_window_s=settings.withdraw_window_s)],
                stop=[
                    OttoTurnStopStrategy(
                        state,
                        base_hold_s=settings.hold_open_s,
                        unfinished_hold_s=settings.hold_open_unfinished_s,
                        silence_commit_s=settings.silence_commit_s,
                        commit_transcript=lambda text, by="silence": session.tap.commit(text, by),
                        eager_release=settings.eager_release,
                    )
                ],
            ),
            user_idle_timeout=settings.silence_reprompt_s,
            vad_analyzer=_vad(settings),
        ),
    )

    session.tap = CallerTap(state, session.on_user_line, session.on_line_extended)
    # Voice v6 (G1): the pipeline hears the caller from here; the early greeting's own watch stops.
    if websocket is not None:
        session.tap.on_first_audio = lambda: setattr(websocket, "pipeline_listening", True)
    session.context = context
    session.llm = llm
    session.prosody = settings.prosody and tts_choice_cartesia
    style = StyleEnforcer(
        state,
        session.metrics,
        llm=llm,
        comma_trim=settings.comma_trim,
        owner=start.owner_name,
        laughter=laughter,
        prosody=session.prosody,
        on_asked=session.on_asked,
        facts=session.facts,
        ledger=session.ledger,
        on_reply_done=session.on_reply_done,
    )
    session.shaper = style.shaper
    session.enforcer = style
    style.reply_flags = session.reply_flags
    style.first_piece_wait_s = settings.first_piece_wait_s
    session.voice_out = VoiceOut(state, acks, session.metrics, ack_mode=settings.ack_mode)
    session.voice_out.turn_end_listeners.append(session.on_turn_end)
    session.voice_out.opener_wait_s = settings.opener_wait_s
    session.voice_out.still_after_s = settings.still_after_opener_s
    if session.openers_on:
        session.voice_out.opener_source = session.take_opener
    session.voice_out.marks = settings.playout_marks
    # The early greeting logs its own first audio; this one only when the live voice greets.
    session.voice_out.stream_started_mono = 0.0 if session.greeting_job is not None else state.started_mono
    if serializer is not None:
        serializer.on_mark = session.voice_out.on_mark
    state.on_withdraw = session.on_withdraw
    # Voice v7: a released turn Pipecat still holds open can be ended, and every release arms the dead-air watchdog.
    state.force_turn_end = session.tap.force_stop
    state.on_final_confirmed = session.on_final_confirmed
    state.on_release = session.on_release

    session.voice_tap = VoiceTap(state)
    processors = [input_proc, SilenceFeeder(), stt, session.tap, user_agg, llm, style, session.voice_tap, voice, session.voice_out, output_proc, assistant_agg]

    session.assistant_agg = assistant_agg
    register_tools(
        llm, session.api, talk_tools, session.call_id, session.transcript, session.on_tool_result, session.run_model_now,
        spoke_already=lambda: state.model_text_this_response,
        precheck=session.office_result,
    )

    gate = getattr(llm, "_speculation_gate", None)
    if gate is not None:
        gate_process = gate.process

        def watched(frame, direction):
            # T9: the model's first words of a reply, held (speculative) or not.
            if isinstance(frame, LLMTextFrame) and frame.text.strip():
                now = time.monotonic()
                if gate.is_speculating:
                    if not state.spec_text_mono:
                        state.spec_text_mono = now
                else:
                    session.metrics.model_text(now)
            return gate_process(frame, direction)

        gate.process = watched

    @llm.event_handler("on_before_process_frame")
    async def _on_llm_frame(_llm, frame):
        # Every model request, from a caller turn or a tool result: the shaped context.
        if isinstance(frame, LLMContextFrame):
            await session.prepare(frame.context)

    @llm.event_handler("on_after_push_frame")
    async def _on_llm_push(_llm, frame):
        # Counted where the model pushes, not downstream, so "one sec" never races its own words.
        if isinstance(frame, LLMFullResponseStartFrame):
            state.model_busy = True
            state.model_text_this_response = False
            state.model_text_raw = ""
            state.response_has_tool_call = False
        elif isinstance(frame, LLMFullResponseEndFrame):
            state.model_busy = False
        elif isinstance(frame, FunctionCallsStartedFrame):
            state.response_has_tool_call = True
        elif isinstance(frame, LLMTextFrame):
            state.model_text_raw += frame.text
            if frame.text.strip():
                state.model_text_this_response = True

    @llm.event_handler("on_function_calls_started")
    async def _on_tools_started(_llm, _calls):
        session.on_tools_started(len(_calls or []) or 1)
        session.before_tool()
        names = [getattr(c, "function_name", "") for c in (_calls or [])]
        # Not awaited: the hold waits HOLD_DELAY_S and is skipped if the result beat it.
        session._tasks.append(asyncio.create_task(session.voice_out.play_hold(names, delay_s=settings.hold_delay_s)))

    @user_agg.event_handler("on_user_turn_idle")
    async def _on_idle(_agg, *args):
        await session.on_idle()

    @assistant_agg.event_handler("on_assistant_turn_stopped")
    async def _on_assistant(_agg, message):
        await session.on_assistant_line(message.content or "", bool(message.interrupted))

    return processors, context, user_agg, assistant_agg


async def _run_pipeline(websocket: WebSocket, settings: Settings, session: CallSession, call_data) -> None:
    start = session.start
    assert start is not None

    tts_choice = providers.pick_tts(settings)
    llm_choice = providers.pick_llm(settings)
    providers.log_choices(tts_choice, llm_choice)

    serializer = MarkingTelnyxSerializer(
        stream_id=call_data["stream_id"],
        outbound_encoding=call_data.get("outbound_encoding") or "PCMU",
        inbound_encoding="PCMU",
        call_control_id=session.call_id,
        api_key=settings.telnyx_api_key or None,
        # Hang-ups go through CallControl after the goodbye has played.
        params=MarkingTelnyxSerializer.InputParams(audio_in_sample_rate=8000, audio_out_sample_rate=8000, auto_hang_up=False),
    )
    mixer = None
    if settings.ambient == "room":
        from .ambient import RoomToneMixer

        mixer = RoomToneMixer(level_db=settings.ambient_level_db)
    transport = FastAPIWebsocketTransport(
        websocket=websocket,
        params=FastAPIWebsocketParams(
            audio_in_enabled=True,
            audio_out_enabled=True,
            add_wav_header=False,
            serializer=serializer,
            audio_out_mixer=mixer,
            # Voice v5: 20 ms packets (Telnyx's smallest): the first reply audio leaves sooner.
            audio_out_10ms_chunks=max(2, settings.out_chunk_ms // 10),
        ),
    )

    acks = None
    kinds = clip_kinds(settings.ack_mode, settings.openers)
    if kinds:
        acks = library_for(providers.clip_key(settings, tts_choice), providers.ack_renderer(settings, tts_choice), settings.ack_cache_dir)
        # Voice v6: never waited on: clips not ready yet are rendered in the background.
        if not acks._ready:
            session._tasks.append(asyncio.create_task(acks.ensure(kinds)))
    session.acks = acks
    session.openers_on = settings.openers and acks is not None
    if settings.openers:
        from .acks import OPENER_LINES

        from .acks import OPENER_MAX_MS, duration_ms

        usable = [t for t in OPENER_LINES if acks is not None and t in acks.clips and duration_ms(acks.clips[t]) <= OPENER_MAX_MS]
        logger.info(
            f"openers: {len(usable)} of {len(OPENER_LINES)} short enough in this voice (<= {OPENER_MAX_MS} ms)"
            + ("" if usable or not acks._ready else ": openers off for this call")
            + ("" if acks._ready else " (clips still rendering)")
        )
        session.openers_on = session.openers_on and (bool(usable) or not acks._ready)

    stt = session.stt or providers.build_stt(settings)
    session.stt = stt
    # One mood per call (voice v3): style only, held all call.
    session.style = pick_style()
    logger.info(f"call style {session.style}")
    prompt = start.prompt + style_block(session.style)
    llm = providers.build_llm(settings, llm_choice, prompt)
    tts = providers.build_tts(settings, tts_choice)
    # The Telnyx voice the watchdog switches a call to if its voice dies.
    # Voice v8: the Telnyx backup voice is built only when settings ask for it (real call 11: built
    # beside Cartesia, its idle socket was closed by the server and its failed reconnects pushed
    # errors into the call). Without it, a dead voice goes to the fallback line and hang-up.
    backup = providers.build_tts(settings, providers.backup_tts(settings, tts_choice)) if settings.tts_backup else None
    session.tts_primary, session.tts_backup = tts, backup
    voice = ServiceSwitcher(services=[tts, backup], strategy_type=ServiceSwitcherStrategyManual) if backup is not None else tts

    processors, context, user_agg, assistant_agg = wire_call(
        session, settings, stt=stt, llm=llm, voice=voice, acks=acks, input_proc=transport.input(), output_proc=transport.output(),
        laughter=tts_choice.provider == "cartesia", websocket=websocket, serializer=serializer,
    )
    pipeline = Pipeline(processors)
    worker = PipelineWorker(
        pipeline,
        params=PipelineParams(audio_in_sample_rate=8000, audio_out_sample_rate=8000, enable_metrics=True, enable_usage_metrics=True),
    )
    session.worker = worker

    @transport.event_handler("on_client_connected")
    async def _on_connected(_transport, _client):
        session._tasks.append(asyncio.create_task(session._utterance_worker()))
        if start.call_access == "forwarding_check":
            session._tasks.append(asyncio.create_task(session.end_call("forwarding_check", start.greeting or FORWARDING_CHECK_LINE)))
            return
        if start.call_access == "blocked_daily_limit":
            session._tasks.append(asyncio.create_task(session.end_call("blocked_daily_limit", start.greeting or BLOCKED_LINE)))
            return
        session._tasks.append(asyncio.create_task(session._limits()))
        session._tasks.append(asyncio.create_task(session._voice_watch()))
        session._tasks.append(asyncio.create_task(session.warm_llm(prompt)))
        # The voice's first generation and the recognizer's word list, while the greeting plays (warmup.py).
        session._tasks.append(asyncio.create_task(warm_cartesia(tts)))
        session._tasks.append(asyncio.create_task(send_keyterms(worker, stt, keyterms(start.business_name, start.owner_name, start.prompt))))
        if session.greeting_job is not None:
            # Voice v6 (G1): the greeting went (or is going) straight to Telnyx.
            session._tasks.append(asyncio.create_task(greet_after_early()))
            return
        await speak_greeting()

    async def speak_greeting():
        greeting = random.choice(start.greeting_variants) if start.greeting_variants else start.greeting
        session.ledger.note_line(greeting)
        session.state.note_bot_line(greeting)
        if session.prosody:
            greeting = f'<emotion value="content"/>{greeting}'
        await worker.queue_frames([TTSSpeakFrame(greeting)])

    async def greet_after_early():
        try:
            said = await asyncio.wait_for(asyncio.shield(session.greeting_job), timeout=4.0)
        except Exception:  # noqa: BLE001 - the live voice says it instead
            said = None
        if not said:
            g = session.early_greeting
            if g is not None and g.cut:
                return  # the caller spoke first: never restarted
            logger.info("greeting: no early render, the live voice says it")
            await speak_greeting()
            return
        session.ledger.note_line(said)
        session.state.note_bot_line(said)
        logger.info("greeting posted as the agent's line (not a caller line)")
        session.transcript.add("assistant", said)
        context.add_message({"role": "assistant", "content": said})
        await session._utterances.put(("assistant", said, _iso()))

    @transport.event_handler("on_client_disconnected")
    async def _on_disconnected(_transport, _client):
        logger.info("call stream closed")
        await runner.cancel()

    runner = WorkerRunner(handle_sigint=False)
    await runner.add_workers(worker)
    await runner.run()
