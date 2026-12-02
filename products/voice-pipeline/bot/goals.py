"""Goals, the per-call style and the per-turn STATE note (voice v3).

The server says which goals are still open, why, what is known and any policy
(ai-front-office voice/pipeline-goal.ts); the model is the only author of the
words. This module keeps the latest of those per call and renders one small
system note for each model request: what's known, what's open, the goal to move
on next and why, what Otto has already said, and a one-line summary of the call
before the last few turns.

The style vector is picked once when the call starts and held all call (a person
has one mood per call): style only, never policy.

The question bank is the last resort when the model twice makes no move: a few
wordings per goal, never the same one twice in a call, so the caller is never
left in silence.
"""

from __future__ import annotations

import random
import re
from dataclasses import dataclass, field

from .style import question_from_hint

# ---------------------------------------------------------------------------
# Goals from the server
# ---------------------------------------------------------------------------


@dataclass
class Goals:
    goal: dict | None = None
    open: list[str] = field(default_factory=list)
    known: dict = field(default_factory=dict)
    # An older server sends only next_question: kept as a topic, never read out.
    hint: str | None = None

    def update(self, answer: dict) -> None:
        goal = answer.get("goal")
        if isinstance(goal, dict) and goal.get("id"):
            self.goal = goal
            self.hint = None
            if isinstance(answer.get("open_goals"), list):
                self.open = [str(g) for g in answer["open_goals"]]
            if isinstance(answer.get("known"), dict):
                self.known = {str(k): str(v) for k, v in answer["known"].items()}
        elif answer.get("next_question"):
            q = question_from_hint(answer.get("next_question"))
            if q and (self.goal is None or self.hint is not None):
                self.hint = q

    @property
    def next_id(self) -> str | None:
        if self.goal:
            return str(self.goal.get("id"))
        return "hint" if self.hint else None

    @property
    def open_move(self) -> bool:
        """A goal is still open that needs the caller (not the goodbye)."""
        gid = self.next_id
        return gid is not None and gid != "goodbye"


# ---------------------------------------------------------------------------
# Per-call style vector
# ---------------------------------------------------------------------------

STYLE_AXES = {
    "pace": ("brisk", "easy"),
    "acknowledgements": ("chatty", "lean"),
    "humor": ("dry", "none"),
    "energy": ("bright", "low-key"),
}
_STYLE_WORDS = {
    ("pace", "brisk"): "brisk: short turns, quick to the point",
    ("pace", "easy"): "easygoing: unhurried, a little more room in each turn",
    ("acknowledgements", "chatty"): "chatty reactions (\"oh yeah\", \"hmm, okay\")",
    ("acknowledgements", "lean"): "lean reactions: a word or two, or straight to it",
    ("humor", "dry"): "a dry light touch only when the caller is relaxed",
    ("humor", "none"): "no jokes",
    ("energy", "bright"): "bright and warm",
    ("energy", "low-key"): "calm and low-key",
}


# This call's habit words: a person leans on a few of their own, and they differ
# from call to call (without them a model opens almost every turn with "got it").
HABIT_WORDS = [
    "okay", "alright", "gotcha", "sure", "oh, okay", "mm, okay", "right", "perfect", "sounds good",
    "oh nice", "yep", "okay, cool", "ah, gotcha", "good deal", "no problem", "great",
]


def pick_style(seed: int | None = None) -> dict[str, str]:
    rng = random.Random(seed)
    style = {axis: rng.choice(values) for axis, values in STYLE_AXES.items()}
    style["habit_words"] = ", ".join(f'"{w}"' for w in rng.sample(HABIT_WORDS, 3))
    return style


def style_block(style: dict[str, str]) -> str:
    parts = [_STYLE_WORDS.get((axis, value), value) for axis, value in style.items() if axis != "habit_words"]
    if style.get("habit_words"):
        parts.append(f"your little words this call are {style['habit_words']} (open with one of them or with their words)")
    return (
        "\n\n# This call's style\nHeld all call; style only, never the rules: "
        + "; ".join(parts)
        + "."
    )


# ---------------------------------------------------------------------------
# The STATE note
# ---------------------------------------------------------------------------

STATE_MARK = "STATE (for you only; never read out):"
# The line after the mark: what the note is, in plain words, so it is acted on, not answered.
STATE_LEAD = "Office notes for your next line. Act on them in your own words; never say them."


def state_note(
    goals: Goals,
    already_said: list[str],
    summary: str | None,
    callback_said: bool,
    no_question_turns: int,
) -> str:
    lines = [STATE_MARK, STATE_LEAD]
    if summary:
        lines.append(f"Earlier in the call: {summary}")
    if goals.known:
        lines.append("Known (never ask again): " + "; ".join(f"{k}: {v}" for k, v in goals.known.items()))
    if goals.open:
        lines.append("Still open: " + ", ".join(goals.open))
    g = goals.goal
    if g:
        line = f"Move on next, unless the caller gives you something else to react to: {g.get('about')} (why: {g.get('why')})"
        if g.get("policy"):
            line += f". Rule: {g.get('policy')}"
        if g.get("when") == "near_end":
            line += ". It's a near-the-end question: ask it with the reason"
        lines.append(line + ".")
    elif goals.hint:
        lines.append(f"Still to find out (your own words, never these): {goals.hint}")
    if callback_said:
        lines.append("The callback was already promised: don't say it again, not in the recap or the goodbye.")
    if already_said:
        lines.append("Already said this call (don't open with or reuse these): " + ", ".join(already_said))
    if no_question_turns == 0:
        lines.append("Your last few turns all asked something: this one may be a plain reaction or answer if it fits.")
    return "\n".join(lines)


def call_summary(earlier: list[tuple[str, str]], max_words: int = 40) -> str | None:
    """One line for the turns before the last few: the caller's opening words and
    how many lines went by. Deterministic: no model call."""
    if not earlier:
        return None
    first_caller = next((t for r, t in earlier if r == "user"), "")
    words = first_caller.split()
    opener = " ".join(words[:25]) + ("..." if len(words) > 25 else "")
    said = sum(1 for r, _ in earlier if r == "assistant")
    out = f'the caller opened with "{opener}"; {said} earlier lines from you' if opener else f"{said} earlier lines from you"
    return " ".join(out.split()[:max_words])


# ---------------------------------------------------------------------------
# The move check and the last-resort bank
# ---------------------------------------------------------------------------

_CALLER_QUESTION = re.compile(r"\?\s*$|^(?:who|what|when|where|why|how|which|can|could|do|does|did|is|are|will|would|should)\b", re.I)


def caller_asked(text: str) -> bool:
    return bool(_CALLER_QUESTION.search(text.strip()))


_CLOSE = re.compile(r"\b(?:bye|goodbye|have a (?:good|great|nice) (?:one|day|night|evening)|see you|take care(?!\s+of)|thanks for calling)\b", re.I)


def needs_move(made_move: bool, had_tool_call: bool, caller_text: str, goals: Goals, ending: bool, spoken: str = "", news: bool = False) -> bool:
    """The reply reacted but did not move the call on, and something is still open.
    Answering the caller's own question counts as the move, and so does a close,
    and so does news: a lookup's result spoken since the caller's last line."""
    if had_tool_call or ending or news:
        return False
    if not spoken.strip():
        # Everything was blocked (the facts guard, a note echo): the caller heard nothing.
        return True
    if made_move or _CLOSE.search(spoken):
        return False
    if caller_asked(caller_text):
        return False
    return askable_goal(goals) is not None


REPROMPT_NOTE = (
    "You reacted but didn't move the call on. In one short line, carry on from what you just said and make the move "
    "in the STATE note, in your own words. Don't repeat yourself."
)

BANK = {
    "name": ["And who am I talking to?", "What's your name, by the way?", "Can I grab your name?", "And your name?"],
    "callback": [
        "Is this number the best one to reach you?",
        "Best way to reach you, this number you're on?",
        "And is the number you're calling from good for a call back?",
    ],
    "address": ["And what's the address there?", "Where's the house at?", "What's the address for the visit?", "And where are you located?"],
    "times": ["Want me to see what's open?", "Should I check the calendar for you?"],
    "recap": ["Anything else I should pass along?", "Anything else going on?", "Is there anything else?"],
    "problem": ["What's going on with it?", "So what's happening there?"],
}
GENERIC = ["Anything else I should know?", "What else can I help with?"]


# Known keys (the server's `known`) that close a goal: never asked again.
_KNOWN_CLOSES = {
    "name": ("name",),
    "callback": ("callback",),
    "address": ("address",),
    "problem": ("problem",),
    "times": ("booking", "preferred_time"),
}
# Nothing the bank may ask is still open: a neutral line that moves on without asking.
NEUTRAL = ["Okay, I've got that down.", "Alright, that's all noted.", "Okay, I've got all that."]


def askable_goal(goals: Goals) -> str | None:
    """The goal the bank may ask for: the server's next goal if it is still in the
    latest open_goals and nothing in `known` closes it, else the first such open
    goal; None when nothing is (voice v5: real call 5's bank asked for a name the
    server already had)."""
    def ok(gid: str) -> bool:
        if not gid or gid == "goodbye":
            return False
        if goals.open and gid not in goals.open:
            return False
        return not any(goals.known.get(k) for k in _KNOWN_CLOSES.get(gid, ()))

    if goals.hint and goals.goal is None:
        return "hint"
    gid = str(goals.goal.get("id")) if goals.goal else ""
    if ok(gid):
        return gid
    return next((g for g in goals.open if ok(g)), None)


def bank_question(goals: Goals, used: set[str]) -> str:
    gid = askable_goal(goals) or ""
    if not gid:
        fresh = [p for p in NEUTRAL if p not in used] or NEUTRAL
        choice = random.choice(fresh)
        used.add(choice)
        return choice
    if gid == "hint" and goals.hint:
        pool = [goals.hint]
    elif gid.startswith("question_") and goals.goal and str(goals.goal.get("id")) == gid:
        m = re.search(r'"([^"]+)"', str(goals.goal.get("about", "")))
        q = (m.group(1) if m else "").strip()
        low = q[0].lower() + q[1:] if q else ""
        pool = [f"Oh, and one more thing, {low}", f"Just so we know before coming out, {low}"] if q else GENERIC
    elif gid == "times" and goals.known.get("calendar", "").startswith("looked: times"):
        pool = ["Which one works better for you?", "Does either of those work?"]
    elif gid == "times" and goals.known.get("calendar", "").startswith("looked: nothing"):
        pool = ["What day's best for you?", "Is there a day that works best?"]
    else:
        pool = BANK.get(gid, GENERIC)
    fresh = [p for p in pool if p not in used] or pool or GENERIC
    choice = random.choice(fresh)
    used.add(choice)
    return choice
