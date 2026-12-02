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


# Flux accepts eot_timeout_ms from 500.
TIGHT = Endpointing(eot_threshold=0.6, eot_timeout_ms=500)
DEFAULT = Endpointing(eot_threshold=0.7, eot_timeout_ms=600)
RELAXED = Endpointing(eot_threshold=0.8, eot_timeout_ms=900)

_BY_EXPECTS = {
    "yes_no": TIGHT,
    "name": RELAXED,
    "phone": RELAXED,
    "address": RELAXED,
    "time": RELAXED,
    "free": DEFAULT,
}


def endpointing_for(expects: str | None) -> Endpointing:
    return _BY_EXPECTS.get(expects or "", DEFAULT)
