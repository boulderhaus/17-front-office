"""s2s: one speech-to-speech model owns the call (Gemini Live native audio), chosen with BOT_MODE=s2s.

    Telnyx transport (8 kHz u-law) -> 16 kHz -> Gemini Live (hears, decides, calls tools, speaks) -> 24 kHz
    -> output transport resampled to 8 kHz -> Telnyx

Prosody, emotion and timing come from the one model; nothing edits or splices its turn. Kept from baseline-0
(bot/baseline.py, unchanged, reused here):
- One model owns the turn; the server prompt minus the STATE note, with baseline's line edits, safety turn and
  examples, and turn rules rewritten for speech.
- Open times fetched at call start and put in the prompt (no tool on the times turn). The shop's served towns are
  already in the prompt's Facts ("Area served: ..."): a listed town is answered from the prompt; check_service_area
  stays for an unlisted town or an unclear address. The server checks the area itself on book_slot.
- Tool answers are facts only (baseline.model_view): never the server's steering. The callback is said once; every
  later tool answer says it was already said.
- Tools are called with nothing said first (BLOCKING declarations: the model waits for the answer instead of filling).
  save_intake blocks too: gate run 1 had it NON_BLOCKING and silent, and the model went quiet for 7.6 s after
  calling it with no words; blocking, the goodbye follows its answer.
- No few-shot examples: gate run 1 found the model reusing their phrases in all three calls.
- Turn-taking is the model's own server-side voice activity detection and barge-in, tuned for the phone by env.
- Kept: the cached greeting (rendered in the same Gemini voice), every line posted to the Otto server (from Gemini's
  input and output transcriptions), turn_metrics with first-audio timing, call_metrics with a cost estimate, the
  hang-up after Otto's goodbye, one silence check-in, the call's time limit.

Env: BOT_MODE=s2s; GEMINI_API_KEY (paid key); S2S_MODEL (default gemini-4-live); S2S_VOICE (default en-us-cleo);
S2S_VAD_START / S2S_VAD_END (low|high, default low / high); S2S_SILENCE_MS (default 400); S2S_PREFIX_MS (unset);
S2S_TEMPERATURE (unset: the model's default); S2S_GREETING_TTS_MODEL (default gemini-3.8-flash-tts).
"""

from __future__ import annotations

import array
import asyncio
import base64
import io
import json
import math
import os
import random
import re
import time
import wave
from dataclasses import dataclass, field

from fastapi import WebSocket
from loguru import logger
from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    EndFrame,
    Frame,
    FunctionCallResultProperties,
    InputAudioRawFrame,
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMMessagesAppendFrame,
    LLMRunFrame,
    MetricsFrame,
    TranscriptionFrame,
    TTSAudioRawFrame,
    TTSTextFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.runner.utils import parse_telephony_websocket
from pipecat.serializers.telnyx import TelnyxFrameSerializer
from pipecat.transports.websocket.fastapi import FastAPIWebsocketParams, FastAPIWebsocketTransport
from pipecat.workers.runner import WorkerRunner

from . import baseline
from .baseline import (
    CALLBACK,
    NO_TIMES,
    BaselineCall,
    _iso,
    baseline_prompt,
    baseline_tools,
    model_view,
    prefetch_times,
    schema_for,
)
from .config import Settings
from .greeting import SAMPLE_RATE as GREETING_RATE
from .greeting import EarlyGreeting, GreetingCache, PumpedWebSocket
from .otto_api import OttoApi, OttoApiError, ToolSpec
from .telnyx_call import CallControl

DEFAULT_MODEL = "gemini-4-live"
# Warm, charming, on the phone: "32-year-old Hotel Concierge ... Currently on the phone. Voice is warm and engaging."
DEFAULT_VOICE = "en-us-cleo"
# Voices to audition (Gemini's prebuilt library; ids as /v1beta/voices lists them).
AUDITION_VOICES = (
    "en-us-cleo", "en-us-concierge-6", "en-us-concierge-13", "en-us-lora", "en-us-fola",
    "sulafat", "callirrhoe", "aoede", "despina", "achernar",
)
DEFAULT_GREETING_TTS = "gemini-3.8-flash-tts"
IN_RATE = 16000  # Gemini Live's native input rate
OUT_RATE = 8000  # the phone's
# Gemini paid-tier list prices, $ per 1M tokens (aistudio.google.com/docs/pricing, read 2026-12-02; gemini-4-live,
# the same for 3.8 Live and 3.1 Flash Live). No cached-input price is listed, so cached input counts at full price.
PRICE_TEXT_IN, PRICE_AUDIO_IN, PRICE_TEXT_OUT, PRICE_AUDIO_OUT = 0.75, 3.00, 4.50, 12.00
TELNYX_PER_MIN = 0.0087  # inbound + SIP + media streaming (gate.py's figure)
VOICED_DBFS = -45.0  # the caller's audio louder than this counts as talking (metrics, idle and hang-up only)
EARLY_AUDIO_S = 4.0  # caller audio kept while the model's session opens

# ---------------------------------------------------------------------------- the prompt

TURN_RULES = """# Turn rules (a phone call: everything you say is heard, nothing is read)
1. One or two short sentences per turn, in the relaxed way a friendly front-desk person talks on the phone.
2. At most one question per turn, at the end, asked as a real question ("what's the address there?"), never as a request like "please let me know your address". Then stop talking and let them answer.
3. React to what they said in a few words, joined to your next move in the same breath ("oh, a drip under the sink, and what's the address there?"). Never a short sentence on its own like "Thanks, Sam." Never a bare one-word turn.
4. The recap is one line: what, where and when. It never repeats the callback, and never says "you're all set" or "booked" unless book_slot came back confirmed.
5. Call a tool straight away, with nothing said first: never "let me check" or "one moment". Speak once the answer is back. One tool at a time. Call save_intake once, alone, in your goodbye turn at the very end, never in a turn that asks something.
6. If the caller cut you off, say what you meant in full, in new words; never pick up mid-sentence.
7. If a name, number or street was hard to hear, ask about just that piece once ("sorry, was that 318?").
8. Asked what it costs: say plainly you can't give a number, the owner goes over pricing with them, and carry on with the call in the same turn. Never guess a range or a fee.
9. If the caller's whole turn is just "okay", "yeah" or "mm-hmm", carry on with what comes next; don't ask "anything else?" and don't repeat yourself.
10. A town in the Area served list is covered: say so plainly, with no lookup. Call check_service_area only for a town not on that list or an address you're unsure of.
11. Sound like a real person: warm and unhurried, and match the caller's mood (calm and quick if they're stressed, lighter if they joke). Never read out symbols, lists, slot codes or notes.
12. A line in parentheses is a note from the office, not the caller: act on it, never read it out or mention it."""

SAVE_LINE = "- save_intake once, alone, with your goodbye at the very end (never in a turn that asks something). Never mention saving."
# Gate run 2: told "in the same turn as your goodbye", the model called save_intake while asking the shop's question
# and tacked "Have a good day!" onto it; called beside book_slot, its answer started a second reply.
SAVE_INTAKE = ToolSpec(
    name="save_intake",
    description=(
        "Save what the caller told you for the owner, in their own words, with everything you have. Call it once, "
        "alone, as you say goodbye at the very end, after every question is answered; never with another tool."
    ),
    parameters=baseline.SAVE_INTAKE.parameters,
    path=baseline.SAVE_INTAKE.path,
)
TOOL_LINES_PREFETCHED = [
    "- Coverage: a town in the Area served list is covered. check_service_area only for an unlisted town or an unclear address.",
    "- Once the address is covered, offer two of the open times below as a choice; offer only those.",
    "- book_slot only after they pick one of those times, with its exact slot_start and the address they gave.",
    SAVE_LINE,
]
TOOL_LINES_NO_TIMES = [
    "- Coverage: a town in the Area served list is covered. check_service_area only for an unlisted town or an unclear address.",
    "- No times can be offered on this call (see Open times below): there is nothing to check or book.",
    SAVE_LINE,
]
TOOL_LINES = [
    "- Coverage: a town in the Area served list is covered. check_service_area only for an unlisted town or an unclear address.",
    "- check_availability once the address is covered (from now to a week out). Offer only times it returned.",
    "- book_slot only after they pick one of the offered times, with the address they gave.",
    SAVE_LINE,
]
_SPOKEN_NUMBERS = (
    "- Write numbers the normal way (318 Clark Street, 2:30 PM), never digit by digit;",
    "- Say numbers, times and addresses the way people say them (three-eighteen Clark Street, two-thirty), never digit by digit;",
)


def area_served(prompt: str) -> list[str]:
    """The towns and ZIP codes the server's Facts list ("Area served: Springfield IL, 62701 and nearby.")."""
    m = re.search(r"Area served: (.+?)(?: and nearby)?\.(?:\s|$)", prompt)
    return [t.strip() for t in m.group(1).split(",") if t.strip()] if m else []


# Server lines (matched by their start) that would send the model to a lookup the prompt already answers.
COVERAGE_LINE = ("- coverage: check_service_area", "- coverage: covered when their town is in the Area served list; otherwise check_service_area")
NEVER_SAY_LINE = (
    "- Never say a price, an open time or whether an address is covered unless a tool returned it",
    "- Never say a price, an open time or whether an address is covered unless a tool returned it on this call, the Open times below list it, or their town is in the Area served list.",
)
TIMES_LINE_START = "- times: "
TIMES_PREFETCHED = "- times: once the address is covered, two of the Open times below, then the booking rule"
TIMES_NONE = "- times: none can be offered on this call (see Open times below)"


def s2s_prompt(prompt: str, open_times: str | None = None) -> str:
    """baseline-0's prompt (the server's minus the STATE note, its line edits, safety turn, open times), with the
    turn and tool rules rewritten for a model that hears and speaks, no examples, and the coverage and times lines
    pointed at what the prompt already holds."""
    text = baseline_prompt(prompt, open_times)
    text = text.replace(baseline.TURN_RULES + "\n\n" + baseline.EXAMPLES, TURN_RULES).replace(baseline.TURN_RULES, TURN_RULES)
    for old, new in (
        (baseline.TOOL_LINES_PREFETCHED, TOOL_LINES_PREFETCHED),
        (baseline.TOOL_LINES_NO_TIMES, TOOL_LINES_NO_TIMES),
        (baseline.TOOL_LINES, TOOL_LINES),
    ):
        text = text.replace("\n".join(old), "\n".join(new))
    out = []
    for line in text.replace(*_SPOKEN_NUMBERS).splitlines():
        if line.startswith(COVERAGE_LINE[0]):
            line = COVERAGE_LINE[1]
        elif line.startswith(NEVER_SAY_LINE[0]):
            line = NEVER_SAY_LINE[1]
        elif line.startswith(TIMES_LINE_START) and open_times:
            line = TIMES_NONE if open_times == NO_TIMES else TIMES_PREFETCHED
        elif line.startswith("After check_availability:") and open_times and open_times != NO_TIMES:
            line = "With the Open times:" + line[len("After check_availability:") :]
        out.append(line)
    return "\n".join(out)


# ---------------------------------------------------------------------------- the model


def _env_int(name: str, default: int | None) -> int | None:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        return int(float(raw))
    except ValueError:
        return default


def vad_params():
    """Gemini's own server-side voice activity detection, tuned for the phone. End HIGH: the turn ends sooner after
    the caller stops; start LOW: line noise and echo start fewer false barge-ins. Silence 400 ms (Google: ~800 by
    default, 500-800 recommended; the probe on gemini-4-live showed 300 vs 500 ms moving first audio <100 ms)."""
    from pipecat.services.google.gemini_live.llm import EndSensitivity, GeminiVADParams, StartSensitivity

    start = os.getenv("S2S_VAD_START", "low").strip().lower()
    end = os.getenv("S2S_VAD_END", "high").strip().lower()
    return GeminiVADParams(
        start_sensitivity=StartSensitivity.START_SENSITIVITY_HIGH if start == "high" else StartSensitivity.START_SENSITIVITY_LOW,
        end_sensitivity=EndSensitivity.END_SENSITIVITY_LOW if end == "low" else EndSensitivity.END_SENSITIVITY_HIGH,
        silence_duration_ms=_env_int("S2S_SILENCE_MS", 400),
        prefix_padding_ms=_env_int("S2S_PREFIX_MS", None),
    )


def gemini_key() -> str:
    return os.getenv("GEMINI_API_KEY", "").strip() or os.getenv("GOOGLE_API_KEY", "").strip()


def model_name() -> str:
    return os.getenv("S2S_MODEL", "").strip() or DEFAULT_MODEL


def voice_name() -> str:
    return os.getenv("S2S_VOICE", "").strip() or DEFAULT_VOICE


def build_llm(prompt: str, tools: list[ToolSpec], greet: bool):
    """Gemini Live. greet=False: the cached greeting already played (it is seeded as Otto's first line, no inference);
    greet=True: no clip, so the model says the greeting."""
    from pipecat.services.google.gemini_live.llm import GeminiLiveLLMService

    class OttoGeminiLive(GeminiLiveLLMService):
        """Pipecat 1.17 knows the 3.x Live models; a 4.x one goes down its 2.5 paths (a blank user turn appended to
        the seed, no realtime nudge after a note). Probe 12-02: gemini-4-live answers a note only with the nudge,
        like 3.x, so 4.x and later take the 3.x paths."""

        @property
        def _is_gemini_3(self) -> bool:
            version = self._gemini_version
            return version is not None and version[0] >= 3

    temperature = os.getenv("S2S_TEMPERATURE", "").strip()
    settings = GeminiLiveLLMService.Settings(
        model=model_name(),
        voice=voice_name(),
        system_instruction=prompt,
        language="en-US",
        vad=vad_params(),
        **({"temperature": float(temperature)} if temperature else {}),
    )
    return OttoGeminiLive(
        api_key=gemini_key(),
        settings=settings,
        tools=schema_for(tools),
        inference_on_context_initialization=greet,
    )


# ---------------------------------------------------------------------------- metrics


def level_dbfs(pcm: bytes) -> float:
    samples = array.array("h", pcm[: len(pcm) - len(pcm) % 2])
    if not samples:
        return -90.0
    rms = math.sqrt(sum(x * x for x in samples) / len(samples))
    return 20 * math.log10(rms / 32768) if rms > 0 else -90.0


@dataclass
class Turn:
    n: int
    started: float  # the model's reply started (its first output)
    caller_end: float | None
    call_start: float
    model_audio: float | None = None
    first_audio: float | None = None
    tool_name: str | None = None
    tool_ms: int | None = None
    chars: int = 0
    interrupted: bool = False

    def summary(self) -> dict:
        ms = lambda a, b: int(round((b - a) * 1000)) if a is not None and b is not None else None  # noqa: E731
        return {
            "turn": self.n,
            "bot": "s2s",
            "caller_stop_ms": ms(self.call_start, self.caller_end),
            # From the caller's last voiced audio (local level, not the model's VAD) to the model's first audio out,
            # and to the first audio the transport played.
            "model_first_audio_ms": ms(self.caller_end, self.model_audio),
            "first_audio_ms": ms(self.caller_end, self.first_audio),
            "tool_name": self.tool_name,
            "tool_ms": self.tool_ms,
            "chars_spoken": self.chars,
            "interrupted": self.interrupted,
        }


@dataclass
class S2SMetrics:
    started: float = field(default_factory=time.monotonic)
    turns: list[Turn] = field(default_factory=list)
    current: Turn | None = None
    chars: int = 0
    tool_calls: int = 0
    replies: int = 0
    text_in: int = 0
    audio_in: int = 0
    cached_in: int = 0
    text_out: int = 0
    audio_out: int = 0
    pending_tool: tuple[str, int] | None = None

    def reply_started(self, caller_end: float | None) -> None:
        self.close()
        now = time.monotonic()
        recent = caller_end if caller_end is not None and now - 8.0 <= caller_end <= now else None
        self.current = Turn(n=len(self.turns) + 1, started=now, caller_end=recent, call_start=self.started)
        if self.pending_tool is not None:
            # The lookup ran before the reply that speaks its answer.
            self.current.tool_name, self.current.tool_ms = self.pending_tool
            self.pending_tool = None

    def close(self) -> None:
        if self.current is not None:
            self.turns.append(self.current)
            logger.info("turn_metrics " + json.dumps(self.current.summary()))
            self.current = None

    def model_audio(self) -> None:
        if self.current is not None and self.current.model_audio is None:
            self.current.model_audio = time.monotonic()

    def first_audio(self) -> None:
        if self.current is not None and self.current.first_audio is None:
            self.current.first_audio = time.monotonic()

    def spoke(self, text: str) -> None:
        self.chars += len(text)
        if self.current is not None:
            self.current.chars += len(text)

    def interrupted(self) -> None:
        if self.current is not None:
            self.current.interrupted = True

    def tool(self, name: str, ms: int) -> None:
        self.tool_calls += 1
        self.pending_tool = (name, ms)

    def add(self, data: list) -> None:
        from pipecat.metrics.metrics import LLMUsageMetricsData

        for d in data:
            if not isinstance(d, LLMUsageMetricsData):
                continue
            u = d.value
            self.replies += 1
            audio_in = int(getattr(u, "input_audio_tokens", None) or 0)
            audio_out = int(getattr(u, "output_audio_tokens", None) or 0)
            self.audio_in += audio_in
            self.text_in += max(0, int(u.prompt_tokens or 0) - audio_in)
            self.cached_in += int(getattr(u, "cache_read_input_tokens", None) or 0)
            self.audio_out += audio_out
            self.text_out += max(0, int(u.completion_tokens or 0) - audio_out)

    def usd(self, duration_s: float) -> dict:
        """The model's own cost (each reply bills the whole session context, as Gemini reports it) plus Telnyx."""
        model = (self.text_in * PRICE_TEXT_IN + self.audio_in * PRICE_AUDIO_IN + self.text_out * PRICE_TEXT_OUT + self.audio_out * PRICE_AUDIO_OUT) / 1e6
        minutes = max(duration_s / 60, 1e-6)
        total = model + TELNYX_PER_MIN * minutes
        return {"usd_model": round(model, 4), "usd_total": round(total, 4), "usd_per_min": round(total / minutes, 4)}

    def log_totals(self, duration_s: float) -> None:
        self.close()
        logger.info(
            "call_metrics "
            + json.dumps(
                {
                    "bot": "s2s",
                    "model": model_name(),
                    "voice": voice_name(),
                    "duration_s": round(duration_s, 1),
                    "turns": len(self.turns),
                    "tool_calls": self.tool_calls,
                    "chars_spoken": self.chars,
                    "llm_requests": self.replies,
                    "llm_tokens_in": self.text_in + self.audio_in,
                    "llm_tokens_out": self.text_out + self.audio_out,
                    "tokens_text_in": self.text_in,
                    "tokens_audio_in": self.audio_in,
                    "tokens_cached_in": self.cached_in,
                    "tokens_text_out": self.text_out,
                    "tokens_audio_out": self.audio_out,
                    **self.usd(duration_s),
                }
            )
        )


# ---------------------------------------------------------------------------- taps


class CallerTap(FrameProcessor):
    """Right after the transport's input: the caller's level (when they talk and when they stopped)."""

    def __init__(self, call: "S2SCall"):
        super().__init__()
        self.call = call

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, InputAudioRawFrame):
            self.call.caller_audio(level_dbfs(frame.audio), len(frame.audio) / (2 * frame.sample_rate * max(1, frame.num_channels)))
        await self.push_frame(frame, direction)


class EarlyAudio(FrameProcessor):
    """Just before the model: the caller's audio while its session opens (the model drops audio until then), sent
    on once it is ready. Nothing the caller says over the greeting is lost."""

    def __init__(self, llm, keep_s: float = EARLY_AUDIO_S):
        super().__init__()
        self._llm = llm
        self._keep_s = keep_s
        self._held: list[InputAudioRawFrame] = []
        self._open = False

    def _ready(self) -> bool:
        return bool(getattr(self._llm, "_ready_for_realtime_input", True))  # pipecat 1.17.0 (pinned)

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, InputAudioRawFrame) and direction == FrameDirection.DOWNSTREAM and not self._open:
            if not self._ready():
                self._held.append(frame)
                total = sum(len(f.audio) / (2 * f.sample_rate) for f in self._held)
                while self._held and total > self._keep_s:
                    total -= len(self._held[0].audio) / (2 * self._held[0].sample_rate)
                    self._held.pop(0)
                return
            self._open = True
            if self._held:
                logger.info(f"s2s: {sum(len(f.audio) for f in self._held) / (2 * IN_RATE):.1f} s of caller audio sent on once the session opened")
            for held in self._held:
                await self.push_frame(held, direction)
            self._held = []
        await self.push_frame(frame, direction)


class HeardTap(FrameProcessor):
    """Between the user aggregator and the model: the model's transcription of the caller (going upstream)."""

    def __init__(self, call: "S2SCall"):
        super().__init__()
        self.call = call

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, TranscriptionFrame) and frame.text.strip():
            self.call.heard()
        await self.push_frame(frame, direction)


class ModelTap(FrameProcessor):
    """Between the model and the transport's output: each reply's start, its first audio, what it said."""

    def __init__(self, call: "S2SCall"):
        super().__init__()
        self.call = call

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if direction == FrameDirection.DOWNSTREAM:
            if isinstance(frame, LLMFullResponseStartFrame):
                self.call.reply_started()
            elif isinstance(frame, TTSAudioRawFrame):
                self.call.metrics.model_audio()
            elif isinstance(frame, TTSTextFrame) and frame.text:
                self.call.spoke_this_response = True
                self.call.metrics.spoke(frame.text)
            elif isinstance(frame, LLMFullResponseEndFrame):
                self.call.responding = False
                self.call.reply_ended_at = time.monotonic()
            elif isinstance(frame, InterruptionFrame):
                self.call.responding = False
                self.call.metrics.interrupted()
        await self.push_frame(frame, direction)


class OutTap(FrameProcessor):
    """After the transport's output: when Otto starts and stops being heard, and the model's usage."""

    def __init__(self, call: "S2SCall"):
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


SAY_NOTE = '(Say exactly this, in your own voice, and nothing else: "{line}")'


class S2SCall(BaselineCall):
    """baseline-0's call (posts, limits, goodbye hang-up, finish), with the model's own turn-taking: turns start
    when the model replies, the caller's activity comes from their audio level and the model's transcription."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.metrics = S2SMetrics()  # type: ignore[assignment]
        self.responding = False
        self.reply_ended_at = 0.0
        self.caller_voiced_at = 0.0  # last 20 ms of caller audio above VOICED_DBFS
        self._voiced_run = 0.0
        self.heard_at = 0.0
        self.covered_towns: list[str] = []
        self.greeting_end = 0.0  # the cached greeting goes straight to Telnyx: no BotStoppedSpeaking for it
        self.replies_started = 0
        self.goodbye_reply = -1  # the reply whose line said goodbye

    # -- the caller ---------------------------------------------------------------------------

    def caller_audio(self, dbfs: float, seconds: float) -> None:
        now = time.monotonic()
        if dbfs > VOICED_DBFS:
            self._voiced_run += seconds
            # 100 ms of voice: the caller is talking (a click or a cough doesn't count).
            if self._voiced_run >= 0.1:
                if not self.user_speaking:
                    self.user_started()
                self.caller_voiced_at = now
        else:
            self._voiced_run = 0.0
            if self.user_speaking and now - self.caller_voiced_at > 0.3:
                self.user_speaking = False

    def heard(self) -> None:
        self.heard_at = time.monotonic()
        self.idle_count = 0

    def reply_started(self) -> None:
        self.responding = True
        self.spoke_this_response = False
        self.replies_started += 1
        self.metrics.reply_started(self.caller_voiced_at or None)

    def user_started(self) -> None:
        # The hang-up after a goodbye waits for quiet itself: a "bye" over Otto's goodbye doesn't keep the call.
        self.user_speaking = True
        self.idle_count = 0

    async def on_user_line(self, text: str) -> None:
        self.idle_count = 0
        self.transcript.add("user", text)
        self.post("user", text)

    def promised_without_tool(self, text: str) -> bool:
        # Tools are BLOCKING here: a lookup the model wants runs before it speaks. No nudge.
        return False

    # -- tools ----------------------------------------------------------------------------------

    def handler(self, spec: ToolSpec):
        async def run(params) -> None:
            self.tool_since_user = True
            args = {k: v for k, v in dict(params.arguments or {}).items() if k != "provider_call_id"}
            if spec.name == "book_slot":
                args["diagnostic_fee_accepted"] = False
            self.transcript.add_tool_call(params.tool_call_id, spec.name, json.dumps(args))
            started = time.monotonic()
            try:
                # The server checks the area itself on book_slot, so a town answered from the prompt still books right.
                result = model_view(spec.name, await self.api.run_tool(spec.path, self.call_id, args))
            except Exception as e:  # noqa: BLE001 - the model must never invent an answer
                logger.warning(f"tool={spec.name} failed: {type(e).__name__}")
                result = {"ok": False, "status": "unavailable", "message": "Couldn't reach the office. Don't guess: the owner will call them back."}
            if spec.name == "check_service_area" and args.get("address") and result.get("status") in ("covered", "outside", "unconfigured"):
                self.checked_addresses.append(str(args["address"]))
            if self.callback_said:
                result["callback_promised"] = "already told them the owner will call; don't say it again"
            ms = int((time.monotonic() - started) * 1000)
            self.metrics.tool(spec.name, ms)
            logger.info(f"tool={spec.name} ms={ms} status={result.get('status', '-')}")
            self.transcript.add_tool_result(params.tool_call_id, json.dumps(result))
            # Blocking calls: the model always speaks after the answer (the goodbye, after save_intake).
            await params.result_callback(result, properties=FunctionCallResultProperties(run_llm=True))

        return run

    # -- silence, goodbye, limits --------------------------------------------------------------

    def quiet_for(self) -> float:
        now = time.monotonic()
        last = max(self.caller_voiced_at, self.heard_at, self.bot_stopped_at, self.reply_ended_at, self.greeting_end, self.metrics.started)
        return now - last

    async def on_assistant_line(self, text: str) -> None:
        """baseline's, except a goodbye tacked onto a question ("...do you have any pets? Have a good day!", gate
        run 2) doesn't hang up: the caller is still owed an answer, and the next goodbye ends the call."""
        if not text.strip():
            return
        self.transcript.add("assistant", text)
        self.post("assistant", text)
        sentences = re.split(r"(?<=[.!?])\s*", text)
        if not self.callback_said and any(CALLBACK.search(x) and not x.rstrip().endswith("?") for x in sentences):
            self.callback_said = True
        if baseline.GOODBYE.search(text) and "?" not in text:
            self.goodbye_reply = self.replies_started
            if not self.ending and (self._hangup is None or self._hangup.done()):
                self._hangup = asyncio.create_task(self._hang_up_after_goodbye())

    async def _hang_up_after_goodbye(self) -> None:
        """Hang up once the goodbye has played and the line is quiet. A caller who says more and gets a reply that
        isn't a goodbye keeps the call (a later goodbye starts this again)."""
        deadline = time.monotonic() + 30
        try:
            while time.monotonic() < deadline and not self.ending:
                await asyncio.sleep(0.1)
                if self.bot_speaking or self.responding or self.user_speaking:
                    continue
                if self.replies_started > self.goodbye_reply:
                    if time.monotonic() - self.reply_ended_at > 0.8:
                        return  # the conversation went on
                    continue
                if self.quiet_for() >= 0.8:
                    await self.end_call("agent_goodbye", None)
                    return
        except asyncio.CancelledError:
            pass

    async def idle_watch(self) -> None:
        """One check-in after the silence, then a goodbye (the model words both). The model's own turn-taking emits
        no turn frames, so Pipecat's idle timer never runs; this one does."""
        limit = self.settings.silence_reprompt_s
        while not self.ending:
            await asyncio.sleep(0.25)
            if self.ending or self.bot_speaking or self.responding or self.user_speaking or self.idle_count >= 2:
                continue
            if self.quiet_for() >= limit:
                self.reply_ended_at = time.monotonic()  # the next check-in waits a full silence again
                await self.on_idle()

    async def end_call(self, reason: str, line: str | None) -> None:
        if self.ending or self.worker is None:
            return
        self.ending = True
        self.end_reason = reason
        logger.info(f"ending call reason={reason}")
        if line:
            # No TTS here: the model says the line in its own voice.
            await self.worker.queue_frame(LLMMessagesAppendFrame(messages=[{"role": "user", "content": SAY_NOTE.format(line=line)}], run_llm=True))
            await self.wait_spoken(0.3, timeout=12)
        await self.control.hang_up(self.call_id)
        await self.worker.queue_frame(EndFrame())


# ---------------------------------------------------------------------------- the greeting in the model's voice


def greeting_voice_key() -> str:
    # v2: pauses tightened (tighten_pauses).
    return f"gemini-tts-v2:{os.getenv('S2S_GREETING_TTS_MODEL', '').strip() or DEFAULT_GREETING_TTS}:{voice_name()}"


def tighten_pauses(pcm: bytes, rate: int = GREETING_RATE, max_gap_s: float = 0.2, floor_dbfs: float = -40.0) -> bytes:
    """The TTS leaves a long pause between the greeting's sentences ("...this is Otto. [0.3 s] How can I help?"):
    on the phone that reads as a stall, and the gate counted the tail as a fragment. Pauses longer than max_gap_s
    are cut down to it, from the middle of the pause."""
    step = rate // 50 * 2  # 20 ms of 16-bit PCM
    chunks = [pcm[i : i + step] for i in range(0, len(pcm), step)]
    quiet = [level_dbfs(c) <= floor_dbfs for c in chunks]
    keep = int(max_gap_s / 0.02)
    out, i = [], 0
    while i < len(chunks):
        if not quiet[i]:
            out.append(chunks[i])
            i += 1
            continue
        j = i
        while j < len(chunks) and quiet[j]:
            j += 1
        run = chunks[i:j]
        inner = i > 0 and j < len(chunks)
        if inner and len(run) > keep:
            run = run[: keep // 2] + run[len(run) - (keep - keep // 2) :]
        out.extend(run)
        i = j
    return b"".join(out)


def pcm_from_wav(data: bytes) -> tuple[bytes, int]:
    if data[:4] == b"RIFF":
        with wave.open(io.BytesIO(data)) as w:
            return w.readframes(w.getnframes()), w.getframerate()
    return data, 24000


async def render_greeting(text: str) -> bytes:
    """The greeting in the same Gemini voice (its TTS model takes the Live voice ids), 8 kHz 16-bit PCM."""
    import httpx
    from pipecat.audio.utils import create_stream_resampler

    model = os.getenv("S2S_GREETING_TTS_MODEL", "").strip() or DEFAULT_GREETING_TTS
    body = {
        "contents": [{"parts": [{"text": text}]}],
        "generationConfig": {"responseModalities": ["AUDIO"], "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": voice_name()}}}},
    }
    async with httpx.AsyncClient(timeout=30) as client:
        r = await client.post(
            f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
            headers={"x-goog-api-key": gemini_key()},
            json=body,
        )
    r.raise_for_status()
    part = r.json()["candidates"][0]["content"]["parts"][0]["inlineData"]
    pcm, rate = pcm_from_wav(base64.b64decode(part["data"]))
    if rate != GREETING_RATE:
        pcm = await create_stream_resampler().resample(pcm, rate, GREETING_RATE)
    return pcm


async def render_greetings(cache: GreetingCache, texts: list[str]) -> int:
    """Load each wording from disk or render it, all at once (the TTS takes concurrent requests)."""
    from .acks import trim_silence

    key = greeting_voice_key()
    todo = []
    for text in texts:
        if (key, text) in cache.audio:
            continue
        path = cache._path(key, text)
        if path.exists() and path.stat().st_size > 0:
            cache.audio[(key, text)] = path.read_bytes()
        else:
            todo.append(text)

    async def one(text: str) -> None:
        try:
            pcm = tighten_pauses(trim_silence(await render_greeting(text)))
        except Exception as e:  # noqa: BLE001 - the model greets instead
            logger.warning(f"s2s greeting render failed: {type(e).__name__}")
            return
        if pcm:
            cache.audio[(key, text)] = pcm
            cache.dir.mkdir(parents=True, exist_ok=True)
            cache._path(key, text).write_bytes(pcm)

    await asyncio.gather(*(one(t) for t in todo))
    return sum(1 for t in texts if (key, t) in cache.audio)


async def warm_greetings(settings: Settings) -> None:
    """At service start: every allow-listed shop's greetings in the s2s voice."""
    from .pipeline import greeting_cache

    if not gemini_key():
        logger.warning("s2s: no GEMINI_API_KEY; greetings not warmed")
        return
    api = OttoApi(settings)
    cache = greeting_cache(settings)
    try:
        shops = await api.greetings()
        for shop in shops:
            cache.remember(str(shop.get("to") or ""), [str(v) for v in shop.get("variants") or []])
        ready = 0
        for texts in list(cache.variants.values()):
            ready += await render_greetings(cache, texts)
        logger.info(f"s2s greetings ready: {ready} renders for {len(cache.variants)} numbers ({greeting_voice_key()})")
    except Exception as e:  # noqa: BLE001 - a call renders its own after it ends
        logger.warning(f"s2s greeting warm-up skipped: {type(e).__name__}")
    finally:
        await api.aclose()


# ---------------------------------------------------------------------------- the call's run


async def run_call(websocket: WebSocket, settings: Settings) -> None:
    from .pipeline import greeting_cache

    transport_type, call_data = await parse_telephony_websocket(websocket)
    stream_started = time.monotonic()
    if transport_type != "telnyx":
        logger.warning(f"ws: not a Telnyx stream ({transport_type}); closing")
        await websocket.close()
        return
    if not gemini_key():
        logger.error("s2s: GEMINI_API_KEY is not set; closing (no fallback)")
        await websocket.close()
        return
    call_id = call_data["call_id"] or ""
    from_number = call_data.get("from") or "unknown"
    to_number = call_data.get("to") or ""
    api, control = OttoApi(settings), CallControl(settings)
    call = S2SCall(settings, api, control, call_id, from_number)
    logger.info(f"call stream started (bot=s2s) s2s=gemini-live model={model_name()} voice={voice_name()}")

    voice_key = greeting_voice_key()
    cache = greeting_cache(settings)
    greeting = EarlyGreeting(websocket.send_text, stream_started) if settings.early_greeting else None
    pumped = PumpedWebSocket(websocket, greeting, encoding=call_data.get("outbound_encoding") or "PCMU")
    pumped.start()
    greeting_job: asyncio.Task | None = None
    if greeting is not None:
        cached = cache.pick(voice_key, to_number)
        if cached:
            greeting_job = asyncio.create_task(greeting.play(*cached, "cached"))
    live = asyncio.create_task(control.is_live_call(call_id))
    starting = asyncio.create_task(api.start_call(call_id, to_number, from_number, _iso()))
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
            if greeting is not None and greeting_job is None:
                # Not warmed in memory: a render from an earlier run may be on disk.
                await render_greetings_from_disk(cache, cache.variants.get(to_number, []))
                cached = cache.pick(voice_key, to_number)
                if cached:
                    greeting_job = asyncio.create_task(greeting.play(*cached, "cached"))
        elif greeting is not None:
            await greeting.stop("call not let in")
        await _run(pumped, settings, call, call_data, greeting)
    finally:
        pumped.stop()
        await call.finish(time.monotonic() - stream_started)
        await api.aclose()
        if call.start is not None and call.start.call_access == "allowed":
            asyncio.create_task(render_greetings(cache, cache.variants.get(to_number, [])))


async def render_greetings_from_disk(cache: GreetingCache, texts: list[str]) -> None:
    key = greeting_voice_key()
    for text in texts:
        path = cache._path(key, text)
        if (key, text) not in cache.audio and path.exists() and path.stat().st_size > 0:
            cache.audio[(key, text)] = path.read_bytes()


async def _run(pumped, settings: Settings, call: S2SCall, call_data, greeting) -> None:
    start = call.start
    assert start is not None
    serializer = TelnyxFrameSerializer(
        stream_id=call_data["stream_id"],
        outbound_encoding=call_data.get("outbound_encoding") or "PCMU",
        inbound_encoding="PCMU",
        call_control_id=call.call_id,
        api_key=settings.telnyx_api_key or None,
        # The wire is 8 kHz both ways; the serializer brings the caller up to the pipeline's 16 kHz input.
        params=TelnyxFrameSerializer.InputParams(audio_in_sample_rate=8000, audio_out_sample_rate=8000, auto_hang_up=False),
    )
    transport = FastAPIWebsocketTransport(
        websocket=pumped,
        params=FastAPIWebsocketParams(audio_in_enabled=True, audio_out_enabled=True, add_wav_header=False, serializer=serializer, audio_out_10ms_chunks=2),
    )
    tools = [SAVE_INTAKE if t.name == "save_intake" else t for t in baseline_tools(start)]
    times = None
    if start.call_access == "allowed":
        times = await prefetch_times(call, tools)
    if times:
        dropped = ("check_availability", "book_slot") if times == NO_TIMES else ("check_availability",)
        tools = [t for t in tools if t.name not in dropped]
    prompt = s2s_prompt(start.prompt, times)
    call.covered_towns = area_served(start.prompt)
    if greeting is not None and greeting.started_mono:
        call.greeting_end = greeting.started_mono + greeting.duration_s

    # The greeting already played: it is Otto's first line, seeded without a reply. Otherwise the model says it.
    said = greeting.text if greeting is not None and greeting.started_mono else None
    greet = start.call_access == "allowed" and not said and not (greeting is not None and greeting.cut)
    line = random.choice(start.greeting_variants) if start.greeting_variants else start.greeting
    if start.call_access != "allowed":
        messages: list = []
        greet = False
    elif said:
        messages = [{"role": "assistant", "content": said}]
    elif greet:
        messages = [{"role": "user", "content": SAY_NOTE.format(line=line)}]
    else:
        messages = []
    llm = build_llm(prompt, tools, greet)
    for spec in tools:
        # Every tool BLOCKING: the model waits for the answer, then speaks (no filler before, no silence after).
        llm.register_function(spec.name, call.handler(spec), timeout_secs=15)
    context = LLMContext(messages)
    user_agg, assistant_agg = LLMContextAggregatorPair(context)
    pipeline = Pipeline(
        [
            transport.input(),
            CallerTap(call),
            user_agg,
            HeardTap(call),
            EarlyAudio(llm),
            llm,
            ModelTap(call),
            transport.output(),
            OutTap(call),
            assistant_agg,
        ]
    )
    worker = PipelineWorker(pipeline, params=PipelineParams(audio_in_sample_rate=IN_RATE, audio_out_sample_rate=OUT_RATE, enable_metrics=True, enable_usage_metrics=True))
    call.worker = worker
    call.context = context
    logger.info(
        f"s2s: {len(prompt)} prompt chars, tools {', '.join(t.name for t in tools)}, area {len(call.covered_towns)} terms, "
        f"vad start={os.getenv('S2S_VAD_START', 'low')} end={os.getenv('S2S_VAD_END', 'high')} silence_ms={_env_int('S2S_SILENCE_MS', 400)}, "
        f"greeting {'cached' if said else 'by the model' if greet else 'none'}"
    )

    @user_agg.event_handler("on_user_turn_message_added")
    async def _heard(_agg, message):
        await call.on_user_line(message.content or "")

    @assistant_agg.event_handler("on_assistant_turn_stopped")
    async def _assistant(_agg, message):
        await call.on_assistant_line(message.content or "")

    @transport.event_handler("on_client_connected")
    async def _connected(_transport, _client):
        call._tasks.append(asyncio.create_task(call.poster()))
        if said:
            call.transcript.add("assistant", said)
            call.post("assistant", said)
        # The context reaches the model: its session is seeded (and greets, when no clip played).
        await worker.queue_frame(LLMRunFrame())
        if start.call_access != "allowed":
            line_out = start.greeting if start.call_access == "forwarding_check" and start.greeting else baseline.NOT_LET_IN_LINE
            call._tasks.append(asyncio.create_task(call.end_call(start.call_access, line_out)))
            return
        call._tasks.append(asyncio.create_task(call.limits()))
        call._tasks.append(asyncio.create_task(call.idle_watch()))

    @transport.event_handler("on_client_disconnected")
    async def _disconnected(_transport, _client):
        logger.info("call stream closed")
        await runner.cancel()

    runner = WorkerRunner(handle_sigint=False)
    await runner.add_workers(worker)
    await runner.run()
