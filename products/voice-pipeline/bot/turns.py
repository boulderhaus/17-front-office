"""When a caller's speech should cut the bot off, and when their turn is over.

Start (barge-in). Flux proposes a turn start at the first sound. While the bot
is quiet that opens the turn at once. While the bot is talking, the turn opens on
the first of:
- real words: two recognised words that aren't a backchannel ("mhm", "yeah okay");
- sustained voice: the VAD hears speech for VAD_BARGE_IN_S, it is still voiced
  BARGE_CONFIRM_S later (a cough or a clunk is over by then), and it is loud
  enough relative to what the bot is sending that it can't be the bot's own echo.

Stop. Flux decides the end of turn; Pipecat's eager strategy answers Flux's early
prediction speculatively and keeps the answer only if the turn ends as predicted.
On top of that, when the server says the caller is giving a name, phone number,
address, time or a free answer, the end of turn waits a little longer, and longer
still when the turn looks unfinished (ends on a number, a conjunction, a
preposition; an address with no street word yet), so "The morning works. My name
is Dana." stays one turn.
"""

from __future__ import annotations

import asyncio
import re
import time

from loguru import logger
from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    EagerTranscriptionFrame,
    Frame,
    InterimTranscriptionFrame,
    ProposedUserStartedSpeakingFrame,
    TranscriptionFrame,
    UserStartedSpeakingFrame,
    UserTurnResponseCancelFrame,
    VADUserStartedSpeakingFrame,
    VADUserStoppedSpeakingFrame,
)
from pipecat.turns.user_start.base_user_turn_start_strategy import BaseUserTurnStartStrategy
from pipecat.turns.user_stop import EagerUserTurnStopStrategy

from .state import CallState
from .style import is_backchannel, is_yes_no, word_count

BARGE_IN_MIN_WORDS = 2
# The caller's input must be at most this much quieter than the bot's output to
# count as the caller (line echo of the bot sits well below it).
ECHO_MARGIN_DB = 12.0


def is_real_speech(text: str) -> bool:
    """Enough to cut the bot off (contract A3): two recognised words, not a backchannel."""
    return word_count(text) >= BARGE_IN_MIN_WORDS and not is_backchannel(text)


def louder_than_echo(input_db: float, output_db: float, bot_audio_recent: bool, margin_db: float = ECHO_MARGIN_DB) -> bool:
    """Whether caller-side sound can't be the bot's own audio coming back."""
    if not bot_audio_recent:
        return True
    return input_db > output_db - margin_db


_NUMBER_WORDS = set(
    "zero oh one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen "
    "seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand".split()
)
_TRAILING_OPEN = set("and or but so um uh at on in to of the a an my is it's its for from with by near".split())
_STREET = re.compile(
    r"\b(street|st|avenue|ave|road|rd|drive|dr|lane|ln|boulevard|blvd|court|ct|way|place|pl|parkway|circle|terrace|trail|highway|hwy)\b",
    re.I,
)
RELAXED_EXPECTS = {"address", "phone", "time", "name", "free"}
NAME_HOLD_S = 0.6


def _one_name(text: str) -> bool:
    """A name answer with only one name in it so far ("My name is John.", "It's Dana.")."""
    rest = re.sub(r"^\W*(?:yeah,?\s*|yes,?\s*|um,?\s*)?(?:my name is|my name's|this is|it's|it is|i'm|i am)\s+", "", text.strip(), flags=re.I)
    names = re.findall(r"[A-Za-z][a-z'-]+", rest)
    return len(names) == 1


# A free statement this long gets STATEMENT_HOLD_S before the reply (short answers none).
LONG_STATEMENT_WORDS = 8
STATEMENT_HOLD_S = 0.55


def looks_unfinished(text: str, expects: str | None) -> bool:
    """A transcript that visibly has more coming: it ends on a connective, a
    preposition, "my name is", a comma or a bare number (a phone number still short
    of ten digits). A complete-looking sentence never counts, whatever was asked."""
    words = re.findall(r"[\w']+", text.lower())
    if not words:
        return False
    if expects == "phone":
        digits = sum(len(w) if w.isdigit() else (1 if w in _NUMBER_WORDS else 0) for w in words)
        if digits:
            return digits < 10
    last = words[-1]
    if last.isdigit() or last in _NUMBER_WORDS or last in _TRAILING_OPEN:
        return True
    if text.rstrip().endswith((",", "-")):
        return True
    if re.search(r"\b(?:my name is|name's|it's|this is)\W*$", text.strip(), re.I):
        return True
    return False


# Voice v4 (T2): no blanket beats. Real call 4 held 550 ms after a long statement and
# 900 ms after an address Flux had already finished; Flux's own end of turn handles
# "John... Smith". The only hold is a short one on visibly unfinished words.
MAX_HOLD_S = 0.4
# T3: words unchanged this long, with the line quiet, start a speculative reply.
STABLE_SPECULATE_S = 0.25


def hold_reason(text: str, expects: str | None) -> str | None:
    return "unfinished" if looks_unfinished(text, expects) else None


def hold_open_s(text: str, expects: str | None, base_s: float, unfinished_s: float) -> float:
    """Extra wait after Flux's final end of turn: only when the words visibly have
    more coming, at most MAX_HOLD_S. base_s (HOLD_OPEN_S) is kept for an
    experiment; 0 by default."""
    if hold_reason(text, expects):
        return min(MAX_HOLD_S, unfinished_s)
    return base_s


_FILLER_WORDS = set("hi hello hey um uh uhm so well yeah yes yep okay ok oh right sure and alright wait sorry hold on actually hmm".split())


def eager_release_ok(text: str, expects: str | None) -> bool:
    """Voice v5: the reply may start at Flux's eager end of turn on these words: they
    read finished (not visibly unfinished), and they say something: only greetings
    and fillers ("Hi. Yeah.", the harness's opening line) are the start of a turn,
    unless a yes or no was asked."""
    if not text.strip() or looks_unfinished(text, expects):
        return False
    if expects == "yes_no" and is_yes_no(text):
        return True
    if not early_commit_ok(text, expects):
        return False
    words = re.findall(r"[a-z']+", text.lower())
    return expects == "yes_no" or not all(w in _FILLER_WORDS for w in words)


def _norm_words(text: str) -> list[str]:
    return re.findall(r"[a-z0-9']+", text.lower().replace("’", "'"))


def new_words(committed: str, interim: str) -> list[str]:
    """Words in `interim` past the committed ones (the caller went on), or []."""
    a, b = _norm_words(committed), _norm_words(interim)
    if len(b) <= len(a):
        return []
    # Flux may re-case or re-split the earlier words: compare all but the last committed one.
    head = max(0, len(a) - 1)
    if b[:head] != a[:head]:
        return []
    return b[len(a):]


# Voice v7: a released turn still open this long after its release is ended (real call 7).
RELEASE_STUCK_S = 0.35

# Voice v5: a reply released early is withdrawn if the caller goes on within this
# long of its first audio (or before it has any).
WITHDRAW_WINDOW_S = 0.7


# How much real silence ends a complete-looking turn, by what the caller is answering.
# A free statement gets the most room: people pause mid-sentence for up to a second
# (a 0.5 s fallback cut a slow caller off mid-statement on the harness).
# Only a yes or no gets the short wait. A name ("John... Smith"), an address, a day or
# time, a free statement: the long one. Words that end on a connective or a number
# ("and", "at", "my", "the", "forty") wait longer still.
SILENCE_COMMIT_BY_EXPECTS = {"yes_no": 0.45}
SILENCE_COMMIT_SLOW_S = 1.0
SILENCE_COMMIT_UNFINISHED_S = 1.4


def silence_commit_for(expects: str | None, base_s: float, unfinished: bool = False) -> float:
    """base_s for a yes/no answer, scaled for the rest (0 = the fallback is off)."""
    if base_s <= 0:
        return 0.0
    if unfinished:
        return base_s * (SILENCE_COMMIT_UNFINISHED_S / 0.45)
    quick = SILENCE_COMMIT_BY_EXPECTS.get(expects or "")
    return base_s * (quick / 0.45) if quick else base_s * (SILENCE_COMMIT_SLOW_S / 0.45)


def early_commit_ok(text: str, expects: str | None) -> bool:
    """The silence fallback may end the turn on this transcript at all."""
    if not text.strip():
        return False
    # A single filler or "hi" is the start of a turn, not the end of one.
    return not re.fullmatch(r"\W*(?:hi|hello|hey|um+|uh+|so|well|yeah|okay)\W*", text.strip(), re.I)


def silence_commit_ready(text: str, expects: str | None, quiet_s: float, base_s: float, stt_ended: bool, vad_voiced: bool) -> bool:
    """End the turn on silence only when all agree: the speech recognizer's own end-of-turn
    guess stands (not withdrawn by more speech), the voice detector hears nothing, our
    energy tap has been quiet long enough for what was asked, and the words are a turn."""
    if base_s <= 0 or not stt_ended or vad_voiced or not early_commit_ok(text, expects):
        return False
    return quiet_s >= silence_commit_for(expects, base_s, unfinished=looks_unfinished(text, expects))


class BackchannelAwareStartStrategy(BaseUserTurnStartStrategy):
    def __init__(self, state: CallState, confirm_s: float = 0.15, withdraw_window_s: float = WITHDRAW_WINDOW_S, **kwargs):
        super().__init__(enable_interruptions=True, **kwargs)
        self._state = state
        self._withdraw_window_s = withdraw_window_s
        state.withdraw_window_s = withdraw_window_s
        # The caller tap withdraws through this when Flux's final itself says more.
        state.withdraw_turn = self._withdraw
        self._resume_seen = False
        self._pending = False
        self._confirm_s = confirm_s
        self._vad_voiced = False
        self._confirm_task: asyncio.Task | None = None

    @property
    def resolves_proposed_turn_start_frames(self) -> bool:
        return True

    async def handle_user_turn_started(self):
        self._pending = False
        self._resume_seen = False
        self._state.eager_release_mono = 0.0
        self._state.user_turn_open = True
        self._state.turn_open_mono = time.monotonic()
        await self._cancel_confirm()

    async def handle_user_turn_stopped(self):
        self._pending = False
        self._state.user_turn_open = False

    def withdraw_window_open(self) -> bool:
        s = self._state
        if not s.eager_release_mono or s.user_turn_open:
            return False
        first = s.reply_audio_first_mono
        return not first or time.monotonic() - first <= self._withdraw_window_s

    def _echo_words(self, words: list[str]) -> bool:
        """The new words are all ones the bot itself just said: its echo, not the caller."""
        s = self._state
        said = set(_norm_words(f"{s.opener_text_this_turn} {s.model_text_raw}"))
        return bool(words) and all(w in said for w in words)

    async def _maybe_withdraw(self, frame: Frame) -> bool:
        """Voice v5: the reply went out at the eager end of turn and the caller is
        still talking: stop it, keep it out of the call, and reopen the same turn."""
        s = self._state
        if not s.eager_release_mono:
            return False
        if s.user_turn_open:
            return False
        if not self.withdraw_window_open():
            # Past the window the reply stands, but Flux's turn is still open: it sends no
            # new start of turn, so real words past the released ones are a barge-in here.
            if isinstance(frame, InterimTranscriptionFrame):
                more = new_words(s.eager_release_text, frame.text)
                if is_real_speech(" ".join(more)) and not self._echo_words(more):
                    await self._open_over_bot("caller talking over bot (same recognizer turn)")
                    return True
            return False
        if s.tool_running or s.response_has_tool_call or s.closing():
            return False
        bot_audible = s.bot_playing() or s.bot_audio_recent()
        louder = s.input_peak_db > s.bot_level_recent() - ECHO_MARGIN_DB
        if isinstance(frame, UserTurnResponseCancelFrame):
            # Flux: speech resumed in the same turn. Before any reply audio it can only be the caller.
            if not bot_audible or louder:
                await self._withdraw("caller went on (recognizer: turn resumed)")
                return True
            self._resume_seen = True
            return False
        if isinstance(frame, InterimTranscriptionFrame):
            more = new_words(s.eager_release_text, frame.text)
            if not more or all(is_backchannel(w) for w in more) or self._echo_words(more):
                return False
            if not bot_audible or louder or self._resume_seen:
                await self._withdraw("caller went on (more words)")
                return True
        return False

    async def _withdraw(self, why: str) -> None:
        s = self._state
        s.eager_release_mono = 0.0
        # Flux's own end of turn for these words now starts the redo, not a late duplicate.
        s.committed_text = ""
        s.committed_by = ""
        s.withdrawn_count += 1
        logger.info(f"reply withdrawn: {why}")
        if callable(s.on_withdraw):
            await s.on_withdraw()
        await self._open(why)

    async def process_frame(self, frame: Frame):
        if self._state.eager_release_mono and isinstance(frame, (UserTurnResponseCancelFrame, InterimTranscriptionFrame)):
            if await self._maybe_withdraw(frame):
                return
        if isinstance(frame, BotStartedSpeakingFrame):
            self._state.bot_speaking = True
        elif isinstance(frame, BotStoppedSpeakingFrame):
            self._state.bot_speaking = False
            if self._pending and self._state.caller_speaking and not self._state.bot_playing():
                await self._open_over_bot("bot finished while caller talking")
            self._pending = self._pending and self._state.caller_speaking
        elif isinstance(frame, ProposedUserStartedSpeakingFrame):
            if self._state.bot_speaking or self._state.bot_audio_recent():
                # Over the bot (or its echo tail): wait for proof it's the caller.
                self._pending = True
                if not self._state.speech_onset_mono:
                    self._state.speech_onset_mono = time.monotonic()
                logger.info("caller sound while bot speaking: waiting for real words")
            else:
                await self._open("caller started")
        elif isinstance(frame, VADUserStartedSpeakingFrame):
            self._vad_voiced = True
            if (self._state.bot_speaking or self._state.bot_playing()) and not self._state.user_turn_open:
                if self._state.in_spurt_guard():
                    logger.info("voice at the start of bot speech: left to the word check")
                    return
                if not self._state.speech_onset_mono:
                    self._state.speech_onset_mono = time.monotonic() - (frame.start_secs or 0)
                await self._cancel_confirm()
                self._confirm_task = self.create_task(self._confirm_voice())
        elif isinstance(frame, VADUserStoppedSpeakingFrame):
            self._vad_voiced = False
            if not self._pending and not self._state.user_turn_open:
                self._state.speech_onset_mono = 0.0
        elif isinstance(frame, UserStartedSpeakingFrame):
            await self.report_user_turn_started(enable_interruptions=False, enable_user_speaking_frames=False)
        elif isinstance(frame, InterimTranscriptionFrame) and self._pending:
            if is_real_speech(frame.text):
                await self._open_over_bot("caller talking over bot")
        elif isinstance(frame, TranscriptionFrame) and self._pending:
            # A finished utterance (backchannels and echo never get here: CallerTap keeps them).
            if frame.text.strip() and not is_backchannel(frame.text):
                await self._open_over_bot("caller finished a line over the bot")
            else:
                self._pending = False

    async def _confirm_voice(self):
        """Still voiced after confirm_s, and not the bot's echo: a real cut-in."""
        try:
            await asyncio.sleep(self._confirm_s)
            s = self._state
            # The VAD's own "voiced" state lags by its stop_secs, so ask the level
            # meter whether the caller is still making sound right now.
            if not (self._vad_voiced and s.caller_voiced_now() and (s.bot_speaking or s.bot_playing()) and not s.user_turn_open):
                logger.info(f"voice over bot too short: no cut (in={s.input_db:.0f} dB floor={s.noise_floor_db:.0f} dB)")
                return
            await self._open_over_bot("sustained voice over bot")
        except asyncio.CancelledError:
            pass

    async def _cancel_confirm(self):
        if self._confirm_task and not self._confirm_task.done():
            self._confirm_task.cancel()
        self._confirm_task = None

    async def _open_over_bot(self, why: str):
        """Every way of cutting the bot off has to pass the echo check: words from
        Flux can be the bot's own words coming back."""
        s = self._state
        if not s.caller_over_echo():
            heard = max(s.loud_recent_s, s.utterance_loud_s)
            if heard < ECHO_MIN_SOUND_S and not getattr(self, "_echo_recheck", False):
                # Audit B1: the 0.3 s test ran 0.23 s into the caller's sound, when it could not pass yet.
                # Decide once there is 0.3 s of sound to judge.
                self._echo_recheck = True
                try:
                    await asyncio.sleep(ECHO_MIN_SOUND_S - heard + 0.05)
                    if s.caller_voiced_now(0.15) and not s.user_turn_open and (s.bot_speaking or s.bot_playing()):
                        await self._open_over_bot(why)
                finally:
                    self._echo_recheck = False
                return
            s.echo_rejections += 1
            # No sticky flag (audit B1): the transcript's words decide whether it was the bot's echo.
            logger.info(f"sound over bot looks like echo: no cut (in={s.input_peak_db:.0f} dB bot={s.bot_level_recent():.0f} dB)")
            return
        await self._open(why)

    async def _open(self, why: str):
        self._pending = False
        if self._state.closing():
            logger.info(f"goodbye playing: no new turn ({why})")
            return
        logger.info(f"turn start: {why}")
        await self.report_user_turn_started()

    async def cleanup(self):
        await self._cancel_confirm()
        await super().cleanup()


ECHO_MIN_SOUND_S = 0.3  # caller sound needed before the loudness test can call it echo


class OttoTurnStopStrategy(EagerUserTurnStopStrategy):
    """Flux's end of turn (with eager speculation), held open a little longer when
    the caller is giving something people say in pieces and it looks unfinished.

    Silence fallback (voice v3, step A): when Flux is slow to decide (the first
    free-form statement often ends on Flux's timeout), the turn ends once the
    caller's audio has been really silent for `silence_commit_s` (energy tap) and the
    latest transcript reads complete. The transcript is committed through
    `commit_transcript` (the caller tap), so the context gets the same user line a
    final transcript would give, and Flux's own late final for it is dropped there.
    """

    def __init__(
        self,
        state: CallState,
        base_hold_s: float = 0.0,
        unfinished_hold_s: float = 0.9,
        silence_commit_s: float = 0.0,
        commit_transcript=None,
        eager_release: bool = False,
        **kwargs,
    ):
        super().__init__(**kwargs)
        self._state = state
        self._eager_release = eager_release
        self._release_task: asyncio.Task | None = None
        self._base_hold_s = base_hold_s
        self._unfinished_hold_s = unfinished_hold_s
        self._hold_task: asyncio.Task | None = None
        self._turn_text = ""
        self._partial = ""
        self._silence_commit_s = silence_commit_s
        self._commit_transcript = commit_transcript
        self._silence_task: asyncio.Task | None = None
        self._stt_ended = False
        self._vad_voiced = False
        self._last_words_mono = 0.0
        self._turn_expects: str | None = None
        self._partial_since = 0.0
        self._own_spec = False

    async def handle_user_turn_started(self):
        self._turn_text = ""
        self._partial = ""
        self._stt_ended = False
        self._own_spec = False
        self._turn_expects = self._state.expects
        self._state.turn_expects = self._state.expects
        self._state.release_reported = False
        self._state.release_reason = None
        self._state.flux_trigger = None
        task, self._release_task = self._release_task, None
        if task and not task.done() and task is not asyncio.current_task():
            task.cancel()
        await self._cancel_hold()
        await super().handle_user_turn_started()
        # The watch runs every turn: it also starts a speculative reply on stable words (T3).
        await self._cancel_silence()
        self._silence_task = self.create_task(self._silence_watch())

    async def handle_user_turn_stopped(self):
        self._state.release_reported = False
        await self._cancel_silence()
        await super().handle_user_turn_stopped()

    async def _silence_watch(self):
        """Ends the turn on real silence when Flux hasn't, if the words read complete."""
        try:
            s = self._state
            while True:
                await asyncio.sleep(0.05)
                if not s.user_turn_open:
                    return
                if self._turn_text or self._hold_task is not None or s.final_eot_mono > s.turn_open_mono:
                    continue  # Flux already ended it (or our hold is deciding)
                # Quiet since the last loud frame or the last word the recognizer heard
                # (a soft speaker under the energy floor still moves the words on).
                quiet = time.monotonic() - max(s.last_loud_mono, s.turn_open_mono, self._last_words_mono)
                await self._maybe_speculate(quiet)
                if self._silence_commit_s <= 0 or self._commit_transcript is None:
                    continue
                if not silence_commit_ready(self._partial, self._turn_expects, quiet, self._silence_commit_s, self._stt_ended, self._vad_voiced):
                    continue
                if s.is_bot_echo(self._partial):
                    continue  # the bot's own words coming back are never the caller's turn
                text = self._partial
                logger.info(f"turn end on silence: {int(quiet * 1000)} ms quiet, transcript complete")
                s.silence_commits += 1
                s.release_reason = "silence"
                await self._commit_transcript(text)
                # Let the committed line reach this strategy (and the aggregator) first.
                for _ in range(20):
                    if self._turn_text:
                        break
                    await asyncio.sleep(0.005)
                await self.report_user_turn_stopped(enable_user_speaking_frames=True)
                return
        except asyncio.CancelledError:
            pass

    async def _maybe_speculate(self, quiet: float) -> None:
        """T3: start the reply before Flux's eager end of turn when the words have held
        still for STABLE_SPECULATE_S with the line quiet: Pipecat holds the reply until
        the turn is confirmed and drops it if the caller goes on."""
        if self._speculation is not None or self._own_spec or not self._partial.strip() or self._turn_text:
            return
        now = time.monotonic()
        if now - self._partial_since < STABLE_SPECULATE_S or quiet < STABLE_SPECULATE_S or self._vad_voiced:
            return
        if looks_unfinished(self._partial, self._turn_expects) or not early_commit_ok(self._partial, self._turn_expects):
            return
        if self._state.is_bot_echo(self._partial):
            return
        from pipecat.utils.time import time_now_iso8601

        self._own_spec = True
        self._state.stable_speculations += 1
        logger.info("speculating on stable words (before the recognizer's eager end of turn)")
        await self._speculate(EagerTranscriptionFrame(text=self._partial, user_id="", timestamp=time_now_iso8601()))

    async def _withdraw_own_spec(self) -> None:
        if self._own_spec and self._speculation is not None:
            await self._take_speculation()
            await self.cancel_user_turn_speculation()
            logger.info("stable-words speculation withdrawn: the caller went on")
        self._own_spec = False

    async def _cancel_silence(self):
        task, self._silence_task = self._silence_task, None
        if task and not task.done():
            task.cancel()

    async def process_frame(self, frame: Frame):
        if isinstance(frame, EagerTranscriptionFrame):
            self._state.eager_eot_mono = time.monotonic()
            self._own_spec = False  # Flux's own guess replaces ours
            if frame.text.strip() != self._partial.strip():
                self._partial_since = time.monotonic()
            self._partial = frame.text
            self._stt_ended = True
            self._last_words_mono = time.monotonic()
        elif isinstance(frame, InterimTranscriptionFrame) and frame.text.strip():
            if frame.text.strip() != self._partial.strip():
                # New words: the recognizer's end-of-turn guess no longer stands.
                self._stt_ended = False
                self._last_words_mono = time.monotonic()
                self._partial_since = time.monotonic()
                await self._withdraw_own_spec()
            self._partial = frame.text
        elif isinstance(frame, (UserTurnResponseCancelFrame, ProposedUserStartedSpeakingFrame)):
            self._stt_ended = False
        if isinstance(frame, VADUserStartedSpeakingFrame):
            self._vad_voiced = True
        elif isinstance(frame, VADUserStoppedSpeakingFrame):
            self._vad_voiced = False
        if isinstance(frame, TranscriptionFrame):
            self._turn_text = f"{self._turn_text} {frame.text}".strip()
        elif isinstance(frame, (ProposedUserStartedSpeakingFrame, VADUserStartedSpeakingFrame)) and self._hold_task:
            # They kept going: the turn stays open and Flux's next end of turn decides.
            if not self._hold_task.done():
                self._state.held_turns += 1
                logger.info("turn held open: caller continued")
            await self._cancel_hold()
        if isinstance(frame, TranscriptionFrame):
            result = getattr(frame, "result", None)
            trigger = result.get("trigger") if isinstance(result, dict) else None
            self._state.flux_trigger = str(trigger) if trigger else None
        await super().process_frame(frame)
        if isinstance(frame, EagerTranscriptionFrame) and self._should_release_on_eager(frame.text):
            self._release_task = self.create_task(self._release_on_eager(frame.text))

    def _should_release_on_eager(self, text: str) -> bool:
        s = self._state
        return (
            self._eager_release
            and self._commit_transcript is not None
            and self._release_task is None
            and self._hold_task is None
            and not self._turn_text
            and s.user_turn_open
            and not s.closing()
            and eager_release_ok(text, self._turn_expects)
            and not s.is_bot_echo(text)
        )

    async def _release_on_eager(self, text: str) -> None:
        """Voice v5: start speaking at Flux's eager end of turn. The eager words are
        committed as the caller's line (Flux's own final for them is dropped later,
        or replaces them if it says more); the speculative reply already running on
        them is confirmed at once. The caller going on withdraws it (start strategy)."""
        try:
            s = self._state
            s.release_reason = "eager"
            s.eager_release_text = text
            s.goodbye_before_release = s.goodbye_said
            logger.info("turn released at the eager end of turn: the words read finished")
            await self._commit_transcript(text, "eager")
            for _ in range(20):
                if self._turn_text:
                    break
                await asyncio.sleep(0.005)
            if not s.user_turn_open:
                return
            s.eager_release_mono = time.monotonic()
            await self.report_user_turn_stopped(enable_user_speaking_frames=True)
            # Voice v7 (real call 7): Pipecat won't end a turn while it thinks the caller is
            # still speaking (Flux's start of turn, with Flux's own end swallowed as a
            # duplicate and no voice detector stop after it), and the reply stayed held. A
            # turn still open this long after its release, with no new words, is ended here.
            words = self._partial
            await asyncio.sleep(RELEASE_STUCK_S)
            if (
                s.user_turn_open and s.release_reported and self._partial == words and not self._vad_voiced
                and not s.caller_voiced_now(0.3) and callable(s.force_turn_end)
            ):
                logger.warning("released turn didn't end: ending it")
                await s.force_turn_end()
        except asyncio.CancelledError:
            pass
        finally:
            if self._release_task is asyncio.current_task():
                self._release_task = None

    def _final_reason(self) -> str:
        """Flux's final end of turn, or its force-end timeout (Flux never got confident)."""
        s = self._state
        trig = (s.flux_trigger or "").lower()
        if "timeout" in trig:
            return "timeout"
        # Flux's force-end timeout runs from the end of speech (the energy tap's last loud frame).
        if s.eot_timeout_ms and s.last_loud_mono and s.final_eot_mono > s.last_loud_mono:
            if (s.final_eot_mono - s.last_loud_mono) * 1000 >= 0.85 * s.eot_timeout_ms:
                return "timeout"
        return "final"

    async def report_user_turn_stopped(self, *, enable_user_speaking_frames=None, confirms_speculation: bool = False):
        # The stop can be decided on the eager transcript, before the final one arrives.
        text = self._turn_text or self._partial
        # What was asked when the caller began, not the server's answer to these very
        # words (it can land first and name the next goal's kind).
        expects = self._turn_expects
        if not self._state.release_reason:
            self._state.release_reason = self._final_reason()
        first = not self._state.release_reported
        self._state.release_reported = True
        if first and callable(self._state.on_release):
            # Voice v7: every release, by any path, arms the dead-air watchdog.
            self._state.on_release()
        wait = hold_open_s(text, expects, self._base_hold_s, self._unfinished_hold_s)
        self._state.hold_reason = (hold_reason(text, expects) or "base") if wait > 0 else None
        if wait > 0:
            logger.info(f"turn end held {int(wait * 1000)} ms ({self._state.hold_reason}, expects={expects}, {len(text.split())} words)")
        if wait <= 0:
            await super().report_user_turn_stopped(
                enable_user_speaking_frames=enable_user_speaking_frames, confirms_speculation=confirms_speculation
            )
            return
        await self._cancel_hold()
        self._hold_task = self.create_task(self._hold_then_stop(wait, enable_user_speaking_frames, confirms_speculation))

    async def _hold_then_stop(self, wait: float, enable_user_speaking_frames, confirms_speculation: bool):
        try:
            await asyncio.sleep(wait)
            self._hold_task = None
            await EagerUserTurnStopStrategy.report_user_turn_stopped(
                self, enable_user_speaking_frames=enable_user_speaking_frames, confirms_speculation=confirms_speculation
            )
        except asyncio.CancelledError:
            pass

    async def _cancel_hold(self):
        task, self._hold_task = self._hold_task, None
        if task and not task.done():
            task.cancel()

    async def cleanup(self):
        await self._cancel_hold()
        await self._cancel_silence()
        if self._release_task and not self._release_task.done():
            self._release_task.cancel()
        await super().cleanup()
