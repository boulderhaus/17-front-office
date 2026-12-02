"""End-of-turn timing by what the server says the caller will say next (contract A3).

Flux ends a turn when its end-of-turn confidence passes eot_threshold, or after
eot_timeout_ms of silence regardless. Tight after a yes/no question, relaxed
when the caller is giving a name, number, address, time or a free answer, so a
pause between digit groups is never taken as the end.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class Endpointing:
    eot_threshold: float
    eot_timeout_ms: int


# Flux accepts eot_timeout_ms from 500. eot_timeout_ms is only the force-end backstop
# when Flux's own end-of-turn confidence never gets there; the silence fallback
# (turns.OttoTurnStopStrategy) ends a complete-looking turn sooner.
#
# Voice v3 table (expects: threshold / force-end timeout):
#   yes_no  0.6 / 500   a yes or no is short; a short backstop is right
#   name    0.7 / 900   (v4: threshold 0.8 -> 0.7; a higher one only made Flux slower)
#   phone   0.7 / 900   (digit groups are held open by looks_unfinished)
#   address 0.7 / 1200  people pause mid-address
#   time    0.7 / 1200  "Thursday... morning, I guess"
#   free    0.7 / 1200  was 600: a free answer (the opening statement) was force-ended
TIGHT = Endpointing(eot_threshold=0.6, eot_timeout_ms=500)
DEFAULT = Endpointing(eot_threshold=0.7, eot_timeout_ms=1200)
RELAXED = Endpointing(eot_threshold=0.7, eot_timeout_ms=900)
SLOW = Endpointing(eot_threshold=0.7, eot_timeout_ms=1200)

_BY_EXPECTS = {
    "yes_no": TIGHT,
    "name": RELAXED,
    "phone": RELAXED,
    "address": SLOW,
    "time": SLOW,
    "free": DEFAULT,
}


def endpointing_for(expects: str | None) -> Endpointing:
    return _BY_EXPECTS.get(expects or "", DEFAULT)
