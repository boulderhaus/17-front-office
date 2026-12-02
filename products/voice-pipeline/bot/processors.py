"""The call's own frame processors.

    transport.input -> stt -> CallerTap -> user aggregator -> llm
        -> StyleEnforcer -> tts -> VoiceOut -> transport.output -> assistant aggregator

CallerTap      caller's final lines: drops a backchannel said over the bot, hands
               each real line to the session (utterance post, transcript).
StyleEnforcer  the model's tokens through style.TurnShaper, clause by clause to the
               voice; at the cap it drops the rest and stops the model (contract A2).
VoiceOut       cached clips ("one sec" on tools; acknowledgements when ACK_MODE=on),
               speaking state, the stall watchdog's clock, per-turn timing.
"""

from __future__ import annotations

import asyncio
import re
import time
from collections import deque
from collections.abc import Awaitable, Callable

from loguru import logger
from pipecat.frames.frames import (
    AggregatedTextFrame,
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    Frame,
    InputAudioRawFrame,
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMTextFrame,
    MetricsFrame,
    OutputAudioRawFrame,
    OutputTransportMessageFrame,
    ProposedUserStartedSpeakingFrame,
    ProposedUserStoppedSpeakingFrame,
    TranscriptionFrame,
    TTSAudioRawFrame,
    TTSStoppedFrame,
    TTSTextFrame,
    UserBackchannelFrame,
    UserStartedSpeakingFrame,
    UserStoppedSpeakingFrame,
)
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.utils.text.base_text_aggregator import TextType

from .acks import SAMPLE_RATE, AckLibrary
from .metrics import CallMetrics
from .state import CallState
from .style import FactBook, PhraseLedger, TurnShaper, emotion_for, expects_for_question, is_backchannel, is_yes_no, shares_content

# Lookups the caller waits on: only these get a "one sec". Never save_intake,
# triage_call or mark_spam_call (a real call heard "Give me one sec." then "Thanks for calling.").
HOLD_TOOLS = frozenset({"check_service_area", "check_availability", "get_approved_answer", "book_slot", "request_human"})
# Which stall class a lookup gets (acks.HOLD_CLASSES); the calendar is the longer look.
HOLD_CLASS = {"check_availability": "hold_long", "book_slot": "hold_long"}
# A lookup still running this long after its first stall gets a second, different one.
SECOND_HOLD_S = 2.5
# Step B: silence inside the voice's audio. Sentences of one reply came out as islands
# 0.3-0.5 s apart (each piece of text carries its own leading and trailing silence),
# and each reply started with ~0.14 s of silence. Runs of silence are cut to a beat
# between sentences and to a few ms at the start of a reply; trailing silence at the
# end of a reply is dropped. Speech is never touched.
SILENT_LEVEL = 300  # peak amplitude of a 10 ms block below which it is silence
MAX_PAUSE_S = 0.22
LEAD_SILENCE_S = 0.03


def squeeze_silence(pcm: bytes, sample_rate: int, held: list[bytes], voiced: bool) -> tuple[bytes, bool]:
    """Audio out of `pcm`, with silent 10 ms blocks held in `held` until speech
    resumes (then at most MAX_PAUSE_S of them go out, LEAD_SILENCE_S before the first
    speech of a reply). Returns (audio to send now, voiced so far)."""
    import array

    block = max(2, sample_rate // 100) * 2
    out = bytearray()
    for i in range(0, len(pcm), block):
        chunk = pcm[i : i + block]
        samples = array.array("h", chunk[: len(chunk) - len(chunk) % 2])
        if not samples or max(abs(x) for x in samples) < SILENT_LEVEL:
            held.append(chunk)
            continue
        keep_s = MAX_PAUSE_S if voiced else LEAD_SILENCE_S
        keep = int(keep_s * 100)
        if held:
            out += b"".join(held[-keep:]) if keep else b""
            held.clear()
        out += chunk
        voiced = True
    return bytes(out), voiced

# Voice v8: the opener waits at most this long for Flux's final on an early-released line.
OPENER_FINAL_WAIT_S = 0.6
OPENER_TOKEN_WAIT_S = 1.5  # the opener waits this long at most for the model's first words
# An acknowledgement is suppressed when the real reply is ready within this (A4).
ACK_SUPPRESS_S = 0.35
# "One sec" waits this long after a lookup starts: a result back sooner needs no hold.
HOLD_DELAY_S = 0.3
_QUESTION_START = re.compile(r"^(?:who|what|when|where|why|how|which|can|could|do|does|did|is|are|will|would|should)\b", re.I)


def caller_asked_question(text: str) -> bool:
    t = text.strip()
    return t.endswith("?") or bool(_QUESTION_START.match(t))


def ack_allowed(mode: str, state: CallState, has_clips: bool) -> bool:
    """Contract A4: acknowledgements only in ACK_MODE=on, and never after a
    question, a yes or no, in an emergency, or while ending."""
    if mode != "on" or not has_clips:
        return False
    text = state.last_user_text
    return not (state.emergency_active or state.ending or is_yes_no(text) or caller_asked_question(text))


LOUD_OVER_FLOOR_DB = 10.0
# Peak level over about the last 400 ms of 20 ms frames: speech has pauses
# between words, so the echo guard compares peaks, not the level of one instant.
PEAK_FRAMES = 20
LOUD_WINDOW_FRAMES = 40  # ~0.8 s
ECHO_MARGIN_DB = 12.0


def level_db(pcm: bytes) -> float:
    """RMS level of 16-bit PCM in dBFS."""
    import array
    import math

    samples = array.array("h", pcm[: len(pcm) - len(pcm) % 2])
    if not samples:
        return -90.0
    rms = math.sqrt(sum(x * x for x in samples) / len(samples))
    return 20 * math.log10(rms / 32768) if rms > 0 else -90.0


def smooth_db(prev: float, new: float, attack: float = 0.5, release: float = 0.15) -> float:
    """Fast to rise, slow to fall: a level that follows speech without flicker."""
    k = attack if new > prev else release
    return prev + k * (new - prev)


class CallerTap(FrameProcessor):
    def __init__(
        self,
        state: CallState,
        on_user_line: Callable[[str], Awaitable[None]],
        on_line_extended: Callable[[str, str], Awaitable[None]] | None = None,
        **kwargs,
    ):
        super().__init__(**kwargs)
        self._state = state
        self._on_user_line = on_user_line
        self._on_line_extended = on_line_extended
        self._swallow_stop = False
        self._recent_in: deque[float] = deque(maxlen=PEAK_FRAMES)
        self._loud_window: deque[float] = deque(maxlen=LOUD_WINDOW_FRAMES)
        self.on_first_audio: Callable[[], None] | None = None

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, InputAudioRawFrame):
            if self.on_first_audio is not None:
                self.on_first_audio()
                self.on_first_audio = None
            db = level_db(frame.audio)
            s = self._state
            s.input_db = smooth_db(s.input_db, db)
            self._recent_in.append(db)
            s.input_peak_db = max(self._recent_in)
            s.utterance_peak_db = max(s.utterance_peak_db, db)
            frame_s = len(frame.audio) / (2 * frame.sample_rate)
            over_echo = db > s.bot_level_recent() - ECHO_MARGIN_DB and db > max(-45.0, s.noise_floor_db + LOUD_OVER_FLOOR_DB)
            self._loud_window.append(frame_s if over_echo else 0.0)
            s.loud_recent_s = sum(self._loud_window)
            s.utterance_loud_s = max(s.utterance_loud_s, s.loud_recent_s)
            # Floor follows quiet frames quickly and loud ones very slowly.
            s.noise_floor_db += (0.2 if db < s.noise_floor_db else 0.002) * (db - s.noise_floor_db)
            if db > max(-45.0, s.noise_floor_db + LOUD_OVER_FLOOR_DB):
                s.last_loud_mono = time.monotonic()
        if direction == FrameDirection.DOWNSTREAM and isinstance(frame, TranscriptionFrame):
            text = frame.text or ""
            committed = self._state.committed_text
            if committed:
                by = self._state.committed_by
                withdrawable = by == "eager" and self._state.in_withdraw_window()
                self._state.committed_text = ""
                self._state.committed_by = ""
                # Flux's own end of turn for an early-released line: the withdraw watch ends here.
                self._state.eager_release_mono = 0.0
                if _same_line(committed, text):
                    # Flux's own final for a line the silence fallback already committed.
                    logger.info("late final for a committed line dropped")
                    if by == "eager" and callable(self._state.on_final_confirmed):
                        self._state.on_final_confirmed()
                    # Voice v7 (real call 7): Flux's end of turn still goes on while that turn
                    # hasn't really ended: it is what lets Pipecat end it.
                    self._swallow_stop = not (self._state.user_turn_open and self._state.release_reported)
                    return
                if _extends(committed, text) and self._state.user_turn_open:
                    # Voice v5: the caller went on past the withdraw window and cut in: the
                    # turn they opened is the words after the committed ones.
                    rest = " ".join(text.split()[len(committed.split()):]).strip()
                    if rest:
                        logger.info("late final goes on past a released line: its new words are the open turn's")
                        frame = TranscriptionFrame(text=rest, user_id=frame.user_id, timestamp=frame.timestamp)
                        text = rest
                        committed = ""
                if committed and _extends(committed, text) and withdrawable and callable(self._state.withdraw_turn):
                    # Voice v5: Flux's final says more than the words the reply was released
                    # on, inside the withdraw window: the reply is withdrawn and the full line
                    # is the reopened turn's.
                    await self._state.withdraw_turn("the recognizer's final says more")
                    committed = ""
                if committed and _extends(committed, text):
                    # The caller said more than the committed words ("I smell" -> "I smell
                    # gas"): the full line replaces the partial everywhere, once, and the
                    # danger check runs on it. Not a new turn.
                    logger.info("late final extends a committed line: replacing it")
                    self._swallow_stop = True
                    self._state.last_user_text = text
                    if self._on_line_extended is not None:
                        await self._on_line_extended(committed, text)
                    return
                if committed and by == "eager" and text.strip():
                    # Flux re-heard the words it guessed on: its final replaces them, once.
                    logger.info("late final differs from the eager line: replacing it")
                    self._swallow_stop = True
                    self._state.last_user_text = text
                    if self._on_line_extended is not None:
                        await self._on_line_extended(committed, text)
                    return
            if self._state.is_bot_echo(text):
                # Voice v7: the bot's own words back (the greeting's echo in audio buffered
                # before the recognizer connected): never a caller line.
                logger.info("transcript is the bot's own words: echo dropped")
                self._swallow_stop = not self._state.user_turn_open
                self._state.echo_line_dropped = True
                return
            if self._state.closing():
                logger.info("caller line during the goodbye: not answered")
                self._swallow_stop = True
                return
            if not self._state.user_turn_open and (self._state.echo_suspect or not self._state.caller_over_echo()) and self._state.words_match_bot(text):
                # Audit B1: the loudness/duration test alone dropped real answers said over Otto ("It's the
                # kitchen"); an echo is dropped only when its words are Otto's own.
                logger.info("echo transcript dropped")
                self._swallow_stop = True
                return
            if not self._state.user_turn_open and is_backchannel(text):
                # Said over the bot and never opened a turn: keep talking.
                logger.info("backchannel ignored while bot speaking")
                self._swallow_stop = True
                await self.push_frame(UserBackchannelFrame(text=text, user_id=frame.user_id, timestamp=frame.timestamp), direction)
                return
            self._state.last_user_text = text
            self._state.last_user_final_mono = time.monotonic()
            self._state.final_eot_mono = self._state.last_user_final_mono
            await self.push_frame(frame, direction)
            if text.strip():
                await self._on_user_line(text)
            return
        if direction == FrameDirection.DOWNSTREAM and isinstance(frame, ProposedUserStartedSpeakingFrame):
            self._state.caller_speaking = True
            # Flux proposes a little after the sound began: seed with the recent peak.
            self._state.utterance_peak_db = self._state.input_peak_db
            self._state.utterance_loud_s = self._state.loud_recent_s
        if direction == FrameDirection.DOWNSTREAM and isinstance(frame, ProposedUserStoppedSpeakingFrame):
            self._state.caller_speaking = False
            if self._state.echo_suspect and not self._state.user_turn_open:
                self._state.echo_suspect = False
                self._swallow_stop = False
                return
            if self._swallow_stop:
                self._swallow_stop = False
                return
        await self.push_frame(frame, direction)


    async def force_stop(self) -> None:
        """Voice v7: end a released turn Pipecat still holds open (the caller stopped)."""
        self._state.caller_speaking = False
        await self.push_frame(ProposedUserStoppedSpeakingFrame(), FrameDirection.DOWNSTREAM)

    async def commit(self, text: str, by: str = "silence") -> None:
        """The silence fallback (or the eager release, voice v5) ends the turn on
        `text`: the same user line a final transcript would give (context,
        transcript, utterance post)."""
        from pipecat.utils.time import time_now_iso8601

        self._state.committed_text = text
        self._state.committed_by = by
        self._state.last_user_text = text
        self._state.last_user_final_mono = time.monotonic()
        await self.push_frame(TranscriptionFrame(text=text, user_id="", timestamp=time_now_iso8601()), FrameDirection.DOWNSTREAM)
        if text.strip():
            await self._on_user_line(text)


def _words(t: str) -> list[str]:
    # Apostrophes go: Flux's eager words say "its" where its final says "it's".
    return re.sub(r"[^a-z0-9 ]", "", t.lower().replace("\u2019", "'").replace("'", "")).split()


def _same_line(committed: str, final: str) -> bool:
    """The final says nothing the committed line didn't (same words, or fewer)."""
    wa, wb = _words(committed), _words(final)
    return wa == wb or (bool(wb) and wb == wa[: len(wb)])


def _extends(committed: str, final: str) -> bool:
    """The final starts with the committed words and adds at least one."""
    wa, wb = _words(committed), _words(final)
    return len(wb) > len(wa) and wb[: len(wa)] == wa


_GOODBYE_WORDS = re.compile(r"\b(?:bye|goodbye|have a (?:good|great|nice) (?:one|day|night|evening)|take care(?!\s+of))\b", re.I)


class StyleEnforcer(FrameProcessor):
    def __init__(
        self,
        state: CallState,
        metrics: CallMetrics,
        llm: FrameProcessor | None = None,
        comma_trim: bool = False,
        owner: str | None = None,
        laughter: bool = False,
        prosody: bool = False,
        on_asked: Callable[[str], Awaitable[None]] | None = None,
        facts: FactBook | None = None,
        ledger: PhraseLedger | None = None,
        on_reply_done: Callable[[bool, bool, str], Awaitable[None]] | None = None,
        **kwargs,
    ):
        super().__init__(**kwargs)
        self._state = state
        self._cm = metrics
        self._llm = llm
        self.shaper = TurnShaper(comma_trim=comma_trim, owner=owner, allow_laughter=laughter, facts=facts, ledger=ledger)
        self._after_question = False
        self._on_reply_done = on_reply_done
        self._closed = True  # the current response already ended (cap reached or end seen)
        self._prosody = prosody
        self._tagged = False
        self._on_asked = on_asked
        # Voice v5: the first words go to the voice this long after the model's first
        # token if no clause boundary has come (0 = off).
        self.first_piece_wait_s = 0.0
        self.reply_flags: Callable[[], dict] | None = None
        self._first_piece_task: asyncio.Task | None = None

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, LLMFullResponseStartFrame):
            exempt = self._state.emergency_reply_exempt
            long_ok = self._state.tool_result_pending_reply
            self._state.emergency_reply_exempt = False
            self._state.tool_result_pending_reply = False
            self.shaper.emergency = self._state.emergency_active
            self.shaper.start_turn(
                exempt=exempt,
                ack_played=self._state.ack_played_this_turn,
                long_ok=long_ok,
                closing=self._state.hang_up_after_reply,
            )
            self._closed = False
            self._cancel_first_piece()
            # Voice v6 (G4): what this reply may say, from the call's state.
            for key, value in (self.reply_flags() if self.reply_flags is not None else {}).items():
                setattr(self.shaper, key, value)
            self._tagged = False
            # T6: one question per caller turn. A reply after this turn's question was
            # asked (a second pass, a glued "one thing before I let you go") is not said,
            # unless it is safety or the goodbye.
            self._after_question = self._state.asked_since_caller and not exempt and not self._state.hang_up_after_reply
            self.shaper.last_caller = self._state.last_user_text
            await self.push_frame(frame, direction)
        elif isinstance(frame, LLMTextFrame):
            if self._closed:
                return
            if self._after_question and not self._state.emergency_active:
                self.shaper.rules["after_question_dropped"] = self.shaper.rules.get("after_question_dropped", 0) + 1
                return
            if self._state.goodbye_said:
                # The goodbye has been said: nothing more is spoken on this call.
                self.shaper.rules["after_goodbye_dropped"] = self.shaper.rules.get("after_goodbye_dropped", 0) + 1
                return
            self._cm.first_token(time.monotonic())
            if self.first_piece_wait_s > 0 and self._first_piece_task is None and not self.shaper.spoken:
                self._first_piece_task = self.create_task(self._first_piece_after(self.first_piece_wait_s))
            # Voice v5: an opener already played this turn: the model's words continue from it.
            self.shaper.opener = self._state.opener_text_this_turn
            for chunk in self.shaper.feed(frame.text):
                await self._speak(chunk)
            if self.shaper.done:
                await self._close(stop_model=True)
        elif isinstance(frame, LLMFullResponseEndFrame):
            if not self._closed:
                await self._close(stop_model=False, end_frame=frame)
        elif isinstance(frame, InterruptionFrame):
            self._cancel_first_piece()
            self.shaper.interrupt()
            self._closed = True
            await self.push_frame(frame, direction)
        else:
            await self.push_frame(frame, direction)

    def _cancel_first_piece(self):
        task, self._first_piece_task = self._first_piece_task, None
        if task and not task.done() and task is not asyncio.current_task():
            task.cancel()

    async def _first_piece_after(self, wait_s: float) -> None:
        """Voice v5: the model's first words wait on a clause boundary; if none came
        within wait_s of its first token, the words so far go to the voice."""
        try:
            await asyncio.sleep(wait_s)
            if self._closed or self.shaper.spoken or self._after_question or self._state.goodbye_said:
                return
            self.shaper.opener = self._state.opener_text_this_turn
            for chunk in self.shaper.take_first_piece():
                await self._speak(chunk)
        except asyncio.CancelledError:
            pass

    async def _close(self, *, stop_model: bool, end_frame: LLMFullResponseEndFrame | None = None):
        self._cancel_first_piece()
        self.shaper.opener = self._state.opener_text_this_turn
        for chunk in self.shaper.finish(continues=self._state.response_has_tool_call):
            await self._speak(chunk)
        self._closed = True
        self._state.last_turn_asked = self.shaper.asked
        if self.shaper.spoken and (self.shaper.closing or _GOODBYE_WORDS.search(self.shaper.spoken)):
            # T6: one goodbye a call, from one source: any spoken goodbye counts,
            # with or without a save in the same reply.
            self._state.goodbye_said = True
        if self.shaper.spoken and re.search(r"\banything else\b", self.shaper.spoken, re.I):
            self._state.anything_else_asked = True
        if self.shaper.asked:
            self._state.asked_since_caller = True
            self._state.pending_next_question = None
            question = next((t for t in reversed(self.shaper._emitted) if t.rstrip().endswith("?")), "")
            if question and self._on_asked is not None:
                await self._on_asked(expects_for_question(question))
        self._cm.spoken(self.shaper.words_spoken, self.shaper.rules)
        spoken = self.shaper.spoken
        if spoken and self._state.last_user_text:
            # Logged, not enforced: does the reply reuse a content word of the caller's turn.
            self._cm.overlap(shares_content(spoken, self._state.last_user_text))
        if self.shaper.rules:
            logger.info(f"enforcer rules={self.shaper.rules}")
        await self.push_frame(end_frame or LLMFullResponseEndFrame())
        if self._on_reply_done is not None and not self._state.response_has_tool_call:
            await self._on_reply_done(self.shaper.asked, self.shaper.made_move, spoken)
        if stop_model and self._llm is not None:
            # Cap reached: stop paying for tokens nobody will hear.
            try:
                await self._llm._start_interruption()
                logger.info("enforcer: cap reached, model generation stopped")
            except Exception as e:  # noqa: BLE001 - never fail the call over this
                logger.warning(f"enforcer: could not stop generation: {type(e).__name__}")

    async def _speak(self, chunk: str):
        self._state.reply_text_started = True
        self._cm.first_clause(time.monotonic())
        if self._prosody and not self._tagged:
            # PROSODY=on: one Cartesia emotion tag ahead of the turn's first words.
            self._tagged = True
            emotion = emotion_for(chunk, emergency=self._state.emergency_active, closing=self.shaper.closing)
            if emotion:
                chunk = f'<emotion value="{emotion}"/>{chunk}'
        out = AggregatedTextFrame(text=chunk, text_type=TextType.SENTENCE)
        out.append_to_context = True
        await self.push_frame(out)


class VoiceOut(FrameProcessor):
    def __init__(self, state: CallState, acks: AckLibrary | None, metrics: CallMetrics, ack_mode: str = "tools_only", **kwargs):
        super().__init__(**kwargs)
        self._state = state
        self._acks = acks
        self._cm = metrics
        self._ack_mode = ack_mode
        self._ack_task: asyncio.Task | None = None
        self._used_clips: set[str] = set()
        self._recent_out: deque[float] = deque(maxlen=PEAK_FRAMES)
        self.reply_audio_this_turn = False
        self.last_bot_stopped = 0.0
        self.last_bot_started = 0.0
        self._interrupted_at = 0.0
        self.squeeze = True
        self._held_silence: list[bytes] = []
        self._voiced = False
        self.turn_end_listeners: list[Callable[[], None]] = []
        self.reply_audio_listeners: list[Callable[[], None]] = []
        # Voice v5: the opener (session.take_opener) and how long to wait for real audio first.
        self.opener_source: Callable[[], tuple[str, bytes] | None] | None = None
        self.opener_wait_s = 0.06
        self.still_after_s = 0.9
        self._opener_task: asyncio.Task | None = None
        # Telnyx mark frames: one behind each turn's first reply audio.
        self.marks = False
        self._marks_sent: dict[str, tuple[int, float]] = {}
        self._mark_seq = 0
        # When the call's stream started (for the greeting's first-audio log).
        self.stream_started_mono = 0.0
        self._first_audio_logged = False

    # -- clips ---------------------------------------------------------------------

    async def _ack_after_delay(self):
        try:
            await asyncio.sleep(ACK_SUPPRESS_S)
            if self.reply_audio_this_turn or self._state.user_turn_open:
                return
            picked = self._acks.pick("ack", self._used_clips) if self._acks else None
            if not picked:
                return
            self._state.ack_played_this_turn = True
            self._cm.ack(time.monotonic())
            self._cm.audio_out(time.monotonic())
            await self.push_frame(OutputAudioRawFrame(audio=picked[1], sample_rate=SAMPLE_RATE, num_channels=1))
        except asyncio.CancelledError:
            pass

    def _cancel_ack(self):
        if self._ack_task and not self._ack_task.done():
            self._ack_task.cancel()
        self._ack_task = None

    def _caller_has_floor(self, since: float) -> bool:
        """The caller is talking (their turn is open or Flux hears them), or the reply
        was interrupted since `since`: no clip may play over them."""
        s = self._state
        return s.user_turn_open or s.caller_speaking or self._interrupted_at >= since

    async def play_hold(self, tool_names: list[str] | None = None, delay_s: float = 0.0, second_after_s: float = SECOND_HOLD_S) -> bool:
        """A stall clip when a lookup the caller waits on (HOLD_TOOLS) is still running
        `delay_s` after it started, unless the model already said something. Never
        before saving or triage, never once the result is back, and never over the
        caller (their turn open, or the reply interrupted). Still running
        `second_after_s` later: a second, different clip ("thinking")."""
        s = self._state
        started = time.monotonic()
        if tool_names is not None and not any(n in HOLD_TOOLS for n in tool_names):
            return False
        kind = next((HOLD_CLASS[n] for n in tool_names or [] if n in HOLD_CLASS), "hold_short")
        if delay_s > 0:
            await asyncio.sleep(delay_s)
            if not s.tool_running:
                return False
        if self._ack_mode == "off" or s.reply_text_started or s.model_text_this_response or s.hold_played_this_response or s.ending or not self._acks:
            return False
        if self._caller_has_floor(started):
            return False
        if not await self._play_clip(kind):
            return False
        s.hold_played_this_response = True
        if second_after_s > 0:
            await asyncio.sleep(second_after_s)
            if s.tool_running and not s.reply_text_started and not s.ending and not self._caller_has_floor(started):
                await self._play_clip("thinking")
        return True

    async def play_clip_now(self, kind: str) -> bool:
        """Voice v7: a clip at once, for the dead-air watchdog (no condition but having one)."""
        return await self._play_clip(kind)

    async def _play_clip(self, kind: str) -> bool:
        picked = self._acks.pick(kind, self._used_clips) if self._acks else None
        if not picked:
            return False
        self._cancel_ack()
        now = time.monotonic()
        self._cm.ack(now)
        await self._push_clip(picked[1], now)
        return True

    # -- voice v5: opener and playout marks ------------------------------------------

    def _cancel_opener(self):
        if self._opener_task and not self._opener_task.done():
            self._opener_task.cancel()
        self._opener_task = None

    async def _opener_after(self, wait_s: float) -> None:
        """At release, if no reply audio is ready within wait_s: the planned opener,
        unless the model's first clause is already on its way, the caller has the
        floor, a lookup is running, or it is the safety path or the goodbye."""
        try:
            await asyncio.sleep(wait_s)
            s = self._state
            # Voice v8 (fix 3): an early-released line whose Flux final hasn't come may still be
            # withdrawn (real call 10/11: "Oh, okay." then a restart): wait for it, briefly.
            waited = 0.0
            while s.eager_release_mono and not s.user_turn_open and waited < OPENER_FINAL_WAIT_S:
                await asyncio.sleep(0.05)
                waited += 0.05
            # Gate (Dec 2): an opener played before the model had said anything was an island: the reply
            # came 0.3-0.7 s after it ended, every turn. The opener now waits for the model's first words,
            # so the reply follows it without a gap (their first clause plus the voice's first byte is
            # about the opener's length).
            while (
                not s.model_text_this_response and not self.reply_audio_this_turn and not s.reply_text_started
                and not s.user_turn_open and not s.tool_running and waited < OPENER_TOKEN_WAIT_S
            ):
                await asyncio.sleep(0.02)
                waited += 0.02
            why = (
                "reply ready" if (self.reply_audio_this_turn or s.reply_text_started or s.reply_audio_first_mono)
                else "caller has the floor" if (s.user_turn_open or s.caller_voiced_now(0.1))
                else "closing or safety" if (s.ending or s.closing() or s.emergency_active)
                else "lookup running" if (s.tool_running or s.hold_played_this_response)
                else None
            )
            if why:
                if self.opener_source is not None and getattr(self.opener_source, "__self__", None) is not None:
                    plan = getattr(self.opener_source.__self__, "_opener_plan", None)
                    if plan and plan[1]:
                        logger.info(f"opener skipped: {why}")
                return
            picked = self.opener_source() if self.opener_source is not None else None
            if not picked:
                return
            text, pcm = picked
            s.opener_text_this_turn = text
            now = time.monotonic()
            self._cm.opener(text, now)
            await self._push_clip(pcm, now)
            logger.info(f"opener played ({len(pcm) * 1000 // (2 * SAMPLE_RATE)} ms)")
            if self.still_after_s > 0:
                await asyncio.sleep(len(pcm) / (2 * SAMPLE_RATE) + self.still_after_s)
                # Voice v6 (G3d): the model's words still aren't out: one short "still with you" clip, never dead air.
                if not (self.reply_audio_this_turn or s.reply_text_started or s.user_turn_open or s.ending or s.closing() or s.tool_running or s.hold_played_this_response):
                    if await self._play_clip("still"):
                        logger.info("still-with-you clip played: the reply was slow after the opener")
        except asyncio.CancelledError:
            pass

    async def _push_clip(self, pcm: bytes, now: float) -> None:
        """A cached clip straight to the transport, counted on the playout clock."""
        self._cm.audio_out(now)
        self._cm.level("clip", pcm)
        db = level_db(pcm)
        self._state.add_playout(now, len(pcm) / (2 * SAMPLE_RATE), db)
        self._state.last_output_audio_mono = now
        self._first_reply_audio(now)
        await self.push_frame(OutputAudioRawFrame(audio=pcm, sample_rate=SAMPLE_RATE, num_channels=1))
        await self._mark_after(now, len(pcm) / (2 * SAMPLE_RATE))

    def _first_reply_audio(self, now: float) -> None:
        if not self._state.reply_audio_first_mono:
            self._state.reply_audio_first_mono = now
        if not self._first_audio_logged and self.stream_started_mono:
            self._first_audio_logged = True
            logger.info(f"greeting: first audio written {int((now - self.stream_started_mono) * 1000)} ms after the stream started")

    async def _mark_after(self, now: float, audio_s: float) -> None:
        """A Telnyx mark behind this turn's first reply audio: its echo says when
        Telnyx finished playing that audio (logged as telnyx_playout_ms)."""
        if not self.marks or not self._cm.mark_sent(now, audio_s):
            return
        self._mark_seq += 1
        name = f"r{self._mark_seq}"
        turn = self._cm.current.n if self._cm.current is not None else 0
        self._marks_sent[name] = (turn, now)
        await self.push_frame(OutputTransportMessageFrame(message={"event": "mark", "mark": {"name": name}}))

    def on_mark(self, name: str) -> None:
        """Telnyx echoed a mark (serializer callback)."""
        sent = self._marks_sent.pop(name, None)
        if sent is not None:
            self._cm.mark_echo(sent[0], time.monotonic())

    # -- frames --------------------------------------------------------------------

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        now = time.monotonic()
        if isinstance(frame, (UserStoppedSpeakingFrame, InterruptionFrame, TTSStoppedFrame)):
            # A reply ends or is cut: its trailing silence never goes out.
            self._held_silence.clear()
            if not isinstance(frame, TTSStoppedFrame):
                self._voiced = False
        if self.squeeze and isinstance(frame, TTSAudioRawFrame) and direction == FrameDirection.DOWNSTREAM:
            audio, self._voiced = squeeze_silence(frame.audio, frame.sample_rate, self._held_silence, self._voiced)
            if not audio:
                return
            frame.audio = audio
        if isinstance(frame, UserStoppedSpeakingFrame):
            s = self._state
            self._cm.turn_ended(
                now,
                # G7: what the caller was answering when the turn began (the label used to lag a turn).
                expects=s.turn_expects if s.turn_expects is not None else s.expects,
                speech_end=s.last_loud_mono or None,
                eager_eot=s.eager_eot_mono or None,
                final_eot=s.final_eot_mono or None,
                spec_text=s.spec_text_mono or None,
                hold_reason=s.hold_reason,
                release_reason=s.release_reason,
                flux_trigger=s.flux_trigger,
            )
            s.reply_audio_first_mono = 0.0
            s.opener_text_this_turn = ""
            s.eager_eot_mono = 0.0
            s.final_eot_mono = 0.0
            s.spec_text_mono = 0.0
            s.hold_reason = None
            self._state.ack_played_this_turn = False
            self._state.reply_text_started = False
            self._state.hold_played_this_response = False
            self.reply_audio_this_turn = False
            self._cancel_ack()
            if ack_allowed(self._ack_mode, self._state, bool(self._acks and self._acks.clips)):
                self._ack_task = self.create_task(self._ack_after_delay())
            self._cancel_opener()
            if self.opener_source is not None:
                self._opener_task = self.create_task(self._opener_after(self.opener_wait_s))
            for cb in self.turn_end_listeners:
                cb()
        elif isinstance(frame, (UserStartedSpeakingFrame, InterruptionFrame)):
            self._cancel_ack()
            self._cancel_opener()
            if isinstance(frame, InterruptionFrame):
                self._interrupted_at = now
                # The phone's buffer is flushed by the clear that goes with this,
                # and nothing still owed by the voice is wanted any more.
                self._state.playout_until_mono = now
                self._state.voice_pending.clear()
                self._state.voice_error = False
            if isinstance(frame, InterruptionFrame) and self._state.bot_speaking and self._state.speech_onset_mono:
                self._cm.barge_in(int((now - self._state.speech_onset_mono) * 1000))
                self._state.speech_onset_mono = 0.0
        if isinstance(frame, OutputAudioRawFrame) and direction == FrameDirection.DOWNSTREAM:
            self._cm.audio_out(now)
            db = level_db(frame.audio)
            self._state.output_db = smooth_db(self._state.output_db, db)
            self._recent_out.append(db)
            self._state.output_peak_db = max(self._recent_out)
            self._state.last_output_audio_mono = now
            seconds = len(frame.audio) / (2 * frame.sample_rate * max(1, frame.num_channels))
            self._state.add_playout(now, seconds, db)
            self._first_reply_audio(now)
            if isinstance(frame, TTSAudioRawFrame):
                self._on_voice_audio(frame, now)
            await self.push_frame(frame, direction)
            await self._mark_after(now, seconds)
            return
        if isinstance(frame, TTSAudioRawFrame):
            self._on_voice_audio(frame, now)
        elif isinstance(frame, TTSTextFrame) and direction == FrameDirection.DOWNSTREAM:
            # The voice reports each line as it speaks it: that line is no longer owed.
            if self._state.voice_pending:
                self._state.voice_pending.pop(0)
        elif isinstance(frame, TTSStoppedFrame) and direction == FrameDirection.DOWNSTREAM:
            # The voice finished a stretch: what it was given has been spoken,
            # unless it produced nothing at all (the watchdog's case).
            if self._state.voice_audio_since_pending:
                self._state.voice_pending.clear()
        elif isinstance(frame, MetricsFrame):
            self._cm.add(frame.data)
        elif isinstance(frame, BotStartedSpeakingFrame):
            self._state.bot_speaking = True
            self.last_bot_started = now
        elif isinstance(frame, BotStoppedSpeakingFrame):
            self._state.bot_speaking = False
            self.last_bot_stopped = now
        await self.push_frame(frame, direction)

    def _on_voice_audio(self, frame: TTSAudioRawFrame, now: float) -> None:
        self._cm.level("voice", frame.audio)
        self._state.voice_pending_since = now
        self._state.voice_audio_since_pending = True
        self._state.voice_error = False
        if not self.reply_audio_this_turn:
            self.reply_audio_this_turn = True
            self._cancel_ack()
            self._cancel_opener()
            for cb in self.reply_audio_listeners:
                cb()
        self._cm.reply_audio(now)

    async def wait_quiet(self, since: float, quiet_s: float = 0.4, timeout: float = 15.0) -> None:
        """Wait until the bot has spoken after `since` and then been quiet for quiet_s."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if (
                not self._state.bot_speaking
                and self.last_bot_started > since
                and self.last_bot_stopped > self.last_bot_started
                and time.monotonic() - self.last_bot_stopped >= quiet_s
            ):
                return
            await asyncio.sleep(0.05)
        logger.warning("wait_quiet timed out")

    async def cleanup(self):
        self._cancel_ack()
        self._cancel_opener()
        await super().cleanup()
