"""Per-call state shared by the call's processors. Plain data, one per call."""

from __future__ import annotations

import time
from collections import deque
from dataclasses import dataclass, field

# Window of bot playout an echo can come from: the last ~0.5 s plus line delay.
ECHO_WINDOW_S = 0.6
# Ignore voice triggers this long after the bot starts a new stretch of speech:
# the echo of an onset arrives before the level meters agree it's an echo.
SPURT_GUARD_S = 0.2


EARLY_ECHO_S = 8.0  # the greeting's echo can arrive late in the call's first seconds
ECHO_TAIL_S = 1.5  # how long after the bot's last audio a transcript can still be its echo


@dataclass
class CallState:
    call_id: str = ""
    started_mono: float = field(default_factory=time.monotonic)
    bot_speaking: bool = False
    user_turn_open: bool = False
    caller_speaking: bool = False  # Flux's own start/end of the caller's speech
    last_user_text: str = ""
    last_user_final_mono: float = 0.0
    emergency_active: bool = False
    emergency_level: str | None = None  # urgent, then life_safety (once per level)
    hang_up_after_reply: bool = False
    # The server's latest next step (its wording), until the agent asks a question.
    pending_next_question: str | None = None
    last_turn_asked: bool = True
    goodbye_said: bool = False
    response_has_tool_call: bool = False
    emergency_instruction: str | None = None
    emergency_reply_exempt: bool = False
    # Per bot reply
    ack_played_this_turn: bool = False
    reply_text_started: bool = False
    model_text_this_response: bool = False
    model_text_raw: str = ""
    hold_played_this_response: bool = False
    speech_onset_mono: float = 0.0
    # Rolling levels for the echo guard (dBFS), and when bot audio last went out.
    input_db: float = -90.0
    output_db: float = -90.0
    input_peak_db: float = -90.0
    output_peak_db: float = -90.0
    last_output_audio_mono: float = 0.0
    playout_until_mono: float = 0.0
    # (start, end, dBFS) of each bot audio chunk on the phone's playout clock.
    playout_segments: deque = field(default_factory=lambda: deque(maxlen=400))
    spurt_start_mono: float = 0.0
    # Loudest caller-side frame since Flux proposed the current utterance.
    utterance_peak_db: float = -90.0
    # Seconds of caller-side sound louder than an echo could be: over the last
    # ~0.8 s, and the most of that since the current utterance began.
    loud_recent_s: float = 0.0
    utterance_loud_s: float = 0.0
    # Text sent to the voice that hasn't produced audio yet (dead-voice watchdog).
    voice_pending: list = field(default_factory=list)
    voice_pending_since: float = 0.0  # refreshed by each audio chunk
    voice_pending_first: float = 0.0  # when the oldest unspoken text was sent
    voice_audio_since_pending: bool = False
    voice_error: bool = False
    # Errors from a reconnect we asked for aren't the voice dying.
    voice_error_ignore_until: float = 0.0
    echo_rejections: int = 0
    echo_suspect: bool = False
    # Caller-side loudness: a slow noise-floor estimate and the last loud frame.
    noise_floor_db: float = -70.0
    last_loud_mono: float = 0.0
    held_turns: int = 0
    # Step A: this turn's STT end-of-turn events (eager, final), for the audible-gap log.
    eager_eot_mono: float = 0.0
    final_eot_mono: float = 0.0
    turn_open_mono: float = 0.0
    # Why the end of this turn was held after Flux's final (T9), or None.
    hold_reason: str | None = None
    # A speculative reply's text was ready before the turn was released (T3/T9).
    spec_text_mono: float = 0.0
    # Since the caller's last line: a reply asked something (T6: one question per turn).
    asked_since_caller: bool = False
    stable_speculations: int = 0
    silence_commits: int = 0
    # The caller line the silence fallback committed: Flux's own late final for it is dropped.
    committed_text: str = ""
    expects: str | None = None
    # Voice v5. What the caller was answering when this turn began.
    turn_expects: str | None = None
    # Which event released this turn's reply: eager | final | timeout | silence.
    release_reason: str | None = None
    # Flux's own trigger on its EndOfTurn, when it gave one.
    flux_trigger: str | None = None
    eot_timeout_ms: int = 0
    # The reply was released at the eager end of turn on these words: watched for
    # the caller going on (withdraw window) until Flux's own end of turn arrives.
    committed_by: str = ""
    eager_release_text: str = ""
    eager_release_mono: float = 0.0
    goodbye_before_release: bool = False
    # First reply audio of this turn (opener, clip or voice) went out.
    reply_audio_first_mono: float = 0.0
    # The opener played this turn (its text), for the doubling guard.
    opener_text_this_turn: str = ""
    # A lookup's result was spoken (fast path) since the caller's last line: news is a move.
    lookup_said_this_turn: bool = False
    last_tool_start_mono: float = 0.0
    withdrawn_count: int = 0
    # Voice v7: the stop strategy asked for this turn's end (released); cleared when the
    # turn really ends. Hooks the session sets: a watchdog per release, and a forced stop.
    release_reported: bool = False
    echo_line_dropped: bool = False
    recent_bot_lines: deque = field(default_factory=lambda: deque(maxlen=3))
    on_release: object | None = None
    force_turn_end: object | None = None
    on_final_confirmed: object | None = None
    model_busy: bool = False
    # Voice v6 (G4): "anything else?" was asked on this call (it is asked once).
    anything_else_asked: bool = False
    # The session's hook for a withdrawn reply (set by the session).
    on_withdraw: object | None = None
    withdraw_turn: object | None = None
    withdraw_window_s: float = 0.7

    def in_withdraw_window(self) -> bool:
        """An early-released reply the caller can still take back by going on."""
        if not self.eager_release_mono or self.user_turn_open or self.tool_running or self.response_has_tool_call or self.closing():
            return False
        first = self.reply_audio_first_mono
        return not first or time.monotonic() - first <= self.withdraw_window_s
    tool_result_pending_reply: bool = False
    tool_running: bool = False
    # Ending
    ending: bool = False
    end_reason: str = ""

    def note_bot_line(self, text: str) -> None:
        """What the bot said lately (the greeting, its replies): an echo of it isn't the caller."""
        self.recent_bot_lines.append(text)

    def words_match_bot(self, text: str) -> bool:
        """Most of the transcript's words are the bot's recent words (no timing test)."""
        import re as _re

        words = _re.findall(r"[a-z0-9']+", text.lower())
        if not words:
            return False
        bot = set(_re.findall(r"[a-z0-9']+", " ".join(self.recent_bot_lines).lower()))
        return sum(1 for w in words if w in bot) / len(words) >= 0.8

    def is_bot_echo(self, text: str) -> bool:
        """Voice v7 (item 3): a transcript that is the bot's own words coming back (the
        greeting's echo in audio buffered before the recognizer connected)."""
        import re as _re

        words = _re.findall(r"[a-z0-9']+", text.lower())
        if len(words) < 4:
            return False
        # Gate (volunteer run): the caller answering "It's forty two Birch Lane in Lakeview" right after Otto said
        # "forty-two Birch Lane in Lakeview" was dropped as an echo and the call hung for 10 s. An echo comes back
        # while the bot is heard or just after, never seconds after it went quiet.
        # The greeting's echo in audio buffered before the recognizer connected (v7) can come back late: the
        # call's first seconds keep the old rule.
        early = time.monotonic() - self.started_mono < EARLY_ECHO_S
        if not (early or self.bot_playing() or self.bot_audio_recent(ECHO_TAIL_S)):
            return False
        bot = set(_re.findall(r"[a-z0-9']+", " ".join(self.recent_bot_lines).lower()))
        return sum(1 for w in words if w in bot) / len(words) >= 0.8

    def closing(self) -> bool:
        """The goodbye is under way: nothing the caller says cuts it or gets an answer."""
        return self.hang_up_after_reply or self.ending

    def caller_voiced_now(self, window_s: float = 0.2) -> bool:
        return time.monotonic() - self.last_loud_mono < window_s

    def bot_playing(self) -> bool:
        """Whether the phone is still playing bot audio. Audio is sent ahead of
        playout, so Pipecat's own speaking flag drops before the caller stops
        hearing the bot; this follows the playout clock instead."""
        return time.monotonic() < self.playout_until_mono

    def bot_audio_recent(self, tail_s: float = 0.4) -> bool:
        # The echo of the last bot audio arrives a little after it has played.
        return time.monotonic() < self.playout_until_mono + tail_s

    def add_playout(self, now: float, seconds: float, db: float) -> None:
        start = max(self.playout_until_mono, now)
        if start - self.playout_until_mono > 0.15 or not self.playout_segments:
            self.spurt_start_mono = start  # a new stretch of bot speech begins
        self.playout_until_mono = start + seconds
        self.playout_segments.append((start, self.playout_until_mono, db))

    def bot_level_recent(self, window_s: float = ECHO_WINDOW_S) -> float:
        """Loudest bot audio the phone played in the last window_s: what an echo
        arriving now would be an echo of."""
        now = time.monotonic()
        levels = [db for start, end, db in self.playout_segments if start <= now and end >= now - window_s]
        return max(levels) if levels else -90.0

    def in_spurt_guard(self) -> bool:
        return 0 <= time.monotonic() - self.spurt_start_mono < SPURT_GUARD_S

    def caller_over_echo(self, margin_db: float = 12.0, min_loud_s: float = 0.3) -> bool:
        """The caller is louder than an echo of what the bot just played could be,
        for long enough that it isn't a "mhm" riding on top of the echo."""
        if not self.bot_audio_recent():
            return True
        loud = max(self.input_peak_db, self.utterance_peak_db) > self.bot_level_recent() - margin_db
        return loud and max(self.loud_recent_s, self.utterance_loud_s) >= min_loud_s

    def elapsed(self) -> float:
        return time.monotonic() - self.started_mono
