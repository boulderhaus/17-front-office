"""Per-turn timing and per-call totals (contract A8). JSON log lines with no
transcript text and no phone numbers.

Turn line: turn, expects, caller_stop_ms (since call start), and, measured from
the caller stopping: ack_start_ms, llm_first_token_ms, first_audio_ms (first
real reply audio). tts_first_byte_ms is the voice's own time to first byte;
tool_ms the tool round trip; barge_in_cut_ms the caller's speech onset to the
cut. Call line: duration_s, turns, tool_calls, chars_spoken, stt_seconds,
llm_tokens_in, llm_tokens_out.
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass, field

from loguru import logger


def _ms(start: float | None, end: float | None) -> int | None:
    if start is None or end is None:
        return None
    return int(round((end - start) * 1000))


@dataclass
class TurnRecord:
    n: int
    eot: float
    call_start: float
    expects: str | None = None
    ack_at: float | None = None
    llm_first_token: float | None = None
    reply_audio: float | None = None
    tts_ttfb_ms: int | None = None
    tool_name: str | None = None
    tool_ms: int | None = None
    barge_in_cut_ms: int | None = None
    words: int = 0
    chars: int = 0
    fast_say_at: float | None = None
    rules: dict = field(default_factory=dict)
    # Step A (voice v3): the gap the caller hears. speech_end is the last voiced inbound
    # audio frame before the turn ended (energy tap, not the STT's event); eager_eot and
    # final_eot are when the STT's eager and final end-of-turn arrived; any_audio is the
    # first reply audio of any kind (a hold clip counts) handed to the transport.
    speech_end: float | None = None
    eager_eot: float | None = None
    final_eot: float | None = None
    any_audio: float | None = None
    content_overlap: bool | None = None
    # T9: whether a speculative reply's words were ready at release, when the model's
    # first words came (speculative or not), and why the release was held, if it was.
    spec_ready: bool | None = None
    model_first_text: float | None = None
    hold_reason: str | None = None
    # Voice v5: which event released the reply, whether it was withdrawn, the opener
    # that played, when the first clause reached the voice, and Telnyx's playout
    # confirmation (mark echo) for the first reply audio.
    release_reason: str | None = None
    flux_trigger: str | None = None
    withdrawn: bool = False
    opener: str | None = None
    opener_at: float | None = None
    first_clause_at: float | None = None
    mark_sent_at: float | None = None
    mark_audio_s: float = 0.0
    mark_echo_at: float | None = None
    # Voice v6: a tool call the model made this turn (separate from its first words).
    model_tool_call_at: float | None = None
    # Voice v7: the dead-air watchdog stepped in after this turn's release.
    dead_air: bool = False

    def summary(self) -> dict:
        return {
            "turn": self.n,
            "expects": self.expects,
            "caller_stop_ms": _ms(self.call_start, self.eot),
            "ack_start_ms": _ms(self.eot, self.ack_at),
            "llm_first_token_ms": _ms(self.eot, self.llm_first_token),
            "first_audio_ms": _ms(self.eot, self.reply_audio),
            "tts_first_byte_ms": self.tts_ttfb_ms,
            "tool_name": self.tool_name,
            "tool_ms": self.tool_ms,
            "barge_in_cut_ms": self.barge_in_cut_ms,
            "words_spoken": self.words,
            "chars_spoken": self.chars,
            "enforcer_rules": dict(self.rules),
            "fast_say": self.fast_say_at is not None,
            # Measured from the caller's real end of speech (diagnostics for Step A).
            "audible_gap_ms": _ms(self.speech_end, self.any_audio),
            "eager_eot_after_speech_ms": _ms(self.speech_end, self.eager_eot),
            "final_eot_after_speech_ms": _ms(self.speech_end, self.final_eot),
            "release_after_speech_ms": _ms(self.speech_end, self.eot),
            "content_overlap": self.content_overlap,
            "spec_ready": self.spec_ready,
            "hold_reason": self.hold_reason,
            "model_first_token_after_release_ms": _ms(self.eot, self.model_first_text),
            "first_audio_after_release_ms": _ms(self.eot, self.any_audio),
            "model_tool_call_after_release_ms": _ms(self.eot, self.model_tool_call_at),
            "dead_air": self.dead_air,
            "release_reason": self.release_reason,
            "flux_trigger": self.flux_trigger,
            "withdrawn": self.withdrawn,
            "opener": self.opener,
            "opener_after_release_ms": _ms(self.eot, self.opener_at),
            "first_clause_after_release_ms": _ms(self.eot, self.first_clause_at),
            # Our first write of reply audio to Telnyx's mark echo for it, less the audio
            # ahead of the mark: network both ways plus Telnyx's own playout queue.
            "telnyx_playout_ms": (
                int(round((self.mark_echo_at - self.mark_sent_at - self.mark_audio_s) * 1000))
                if self.mark_echo_at is not None and self.mark_sent_at is not None
                else None
            ),
        }


@dataclass
class CallMetrics:
    started: float = field(default_factory=time.monotonic)
    turns: list[TurnRecord] = field(default_factory=list)
    current: TurnRecord | None = None
    tts_chars: int = 0
    llm_tokens_in: int = 0
    llm_tokens_out: int = 0
    stt_audio_seconds: float = 0.0
    tool_calls: int = 0
    dead_air_steps: int = 0
    logged: list[dict] = field(default_factory=list)
    # Step B: loudness per source (sum of squares, samples) of what went out.
    levels: dict = field(default_factory=dict)

    def level(self, source: str, pcm: bytes) -> None:
        import array

        samples = array.array("h", pcm[: len(pcm) - len(pcm) % 2])
        loud = [x for x in samples if abs(x) > 300]  # speech, not the gaps between words
        if not loud:
            return
        acc = self.levels.setdefault(source, [0.0, 0])
        acc[0] += sum(x * x for x in loud)
        acc[1] += len(loud)

    def level_dbfs(self) -> dict:
        import math

        return {k: round(20 * math.log10(math.sqrt(v[0] / v[1]) / 32768), 1) for k, v in self.levels.items() if v[1]}

    def turn_ended(
        self,
        now: float | None = None,
        expects: str | None = None,
        speech_end: float | None = None,
        eager_eot: float | None = None,
        final_eot: float | None = None,
        spec_text: float | None = None,
        hold_reason: str | None = None,
        release_reason: str | None = None,
        flux_trigger: str | None = None,
    ) -> TurnRecord:
        self.close_turn()
        eot = now or time.monotonic()
        self.current = TurnRecord(
            n=len(self.turns) + 1,
            eot=eot,
            call_start=self.started,
            expects=expects,
            speech_end=speech_end if speech_end and speech_end <= eot else None,
            eager_eot=eager_eot,
            final_eot=final_eot,
            spec_ready=bool(spec_text and spec_text <= eot),
            model_first_text=spec_text if spec_text and spec_text <= eot else None,
            hold_reason=hold_reason,
            release_reason=release_reason,
            flux_trigger=flux_trigger,
        )
        return self.current

    def dead_air(self) -> None:
        self.dead_air_steps += 1
        if self.current is not None:
            self.current.dead_air = True

    def model_tool_call(self, now: float) -> None:
        if self.current is not None and self.current.model_tool_call_at is None:
            self.current.model_tool_call_at = now

    def withdrawn(self) -> None:
        if self.current is not None:
            self.current.withdrawn = True

    def opener(self, text: str, now: float) -> None:
        if self.current is not None and self.current.opener is None:
            self.current.opener = text
            self.current.opener_at = now

    def first_clause(self, now: float) -> None:
        if self.current is not None and self.current.first_clause_at is None:
            self.current.first_clause_at = now

    def mark_sent(self, now: float, audio_s: float) -> bool:
        """The first reply audio of this turn went to the transport, a mark behind it."""
        if self.current is None or self.current.mark_sent_at is not None:
            return False
        self.current.mark_sent_at = now
        self.current.mark_audio_s = audio_s
        return True

    def mark_echo(self, turn: int, now: float) -> None:
        rec = self.current if self.current is not None and self.current.n == turn else next((t for t in self.turns if t.n == turn), None)
        if rec is not None and rec.mark_echo_at is None:
            rec.mark_echo_at = now

    def model_text(self, now: float) -> None:
        """The model's first words of this turn's reply (before any gate or enforcer)."""
        if self.current is not None and self.current.model_first_text is None:
            self.current.model_first_text = now

    def audio_out(self, now: float) -> None:
        """Any reply audio (live voice, a fast-path line, a hold clip) handed to the transport."""
        if self.current is not None and self.current.any_audio is None:
            self.current.any_audio = now

    def overlap(self, shared: bool) -> None:
        if self.current is not None and self.current.content_overlap is None:
            self.current.content_overlap = shared

    def close_turn(self) -> None:
        if self.current is not None:
            self.turns.append(self.current)
            line = self.current.summary()
            self.logged.append(line)
            logger.info("turn_metrics " + json.dumps(line))
            self.current = None

    def reply_audio(self, now: float) -> None:
        if self.current is not None and self.current.reply_audio is None:
            self.current.reply_audio = now

    def first_token(self, now: float) -> None:
        if self.current is not None and self.current.llm_first_token is None:
            self.current.llm_first_token = now

    def ack(self, now: float) -> None:
        if self.current is not None and self.current.ack_at is None:
            self.current.ack_at = now

    def fast_say(self, now: float) -> None:
        """The tool's say line went straight to the voice (no second model pass)."""
        if self.current is not None and self.current.fast_say_at is None:
            self.current.fast_say_at = now

    def tool(self, name: str, ms: int) -> None:
        self.tool_calls += 1
        if self.current is not None:
            self.current.tool_name = name
            self.current.tool_ms = ms

    def barge_in(self, cut_ms: int | None) -> None:
        if self.current is not None:
            self.current.barge_in_cut_ms = cut_ms
        logger.info("barge_in " + json.dumps({"barge_in_cut_ms": cut_ms}))

    def spoken(self, words: int, rules: dict) -> None:
        if self.current is not None:
            self.current.words += words
            for k, v in rules.items():
                self.current.rules[k] = self.current.rules.get(k, 0) + v

    def add(self, data: list) -> None:
        """MetricsFrame data from the services (pipecat metrics classes)."""
        from pipecat.metrics.metrics import (
            LLMUsageMetricsData,
            STTUsageMetricsData,
            TTFBMetricsData,
            TTSUsageMetricsData,
        )

        for d in data:
            name = (d.processor or "").lower()
            if isinstance(d, TTFBMetricsData) and d.value:
                if self.current is not None and "tts" in name and self.current.tts_ttfb_ms is None:
                    self.current.tts_ttfb_ms = int(round(d.value * 1000))
            elif isinstance(d, TTSUsageMetricsData):
                self.tts_chars += int(d.value)
                if self.current is not None:
                    self.current.chars += int(d.value)
            elif isinstance(d, LLMUsageMetricsData):
                self.llm_tokens_in += int(d.value.prompt_tokens or 0)
                self.llm_tokens_out += int(d.value.completion_tokens or 0)
            elif isinstance(d, STTUsageMetricsData):
                self.stt_audio_seconds += float(d.value.audio_seconds or 0)

    def totals(self, duration_sec: float) -> dict:
        self.close_turn()
        return {
            "duration_s": round(duration_sec, 1),
            "turns": len(self.turns),
            "tool_calls": self.tool_calls,
            "dead_air_steps": self.dead_air_steps,
            "chars_spoken": self.tts_chars,
            "stt_seconds": round(self.stt_audio_seconds, 1),
            "llm_tokens_in": self.llm_tokens_in,
            "llm_tokens_out": self.llm_tokens_out,
            "level_dbfs": self.level_dbfs(),
        }

    def log_totals(self, duration_sec: float) -> dict:
        out = self.totals(duration_sec)
        logger.info("call_metrics " + json.dumps(out))
        return out
