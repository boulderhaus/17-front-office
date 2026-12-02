"""Reply-style enforcer: the text between the model and the voice.

Pure functions plus one small per-call state machine (TurnShaper). No Pipecat
imports here, so every rule is unit-tested on its own.

Rules (human-voice playbook, section 2):
- strip markdown, list markers and banned assistant phrases;
- one idea per turn: about 18 words, cut at a clause boundary, hard stop at 22,
  at most two sentences; emergency and safety lines are exempt from the cap;
- no closing question on two turns in a row;
- numbers, times, prices and phone-style digit runs said the way people say them.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

SOFT_WORD_CAP = 18
HARD_WORD_CAP = 22
MAX_SENTENCES = 2
# Turns that carry a tool result, offered times or a read-back (contract A2).
LONG_SOFT_CAP = 30
LONG_HARD_CAP = 34
# The first chunk of a turn may be cut at a comma once it has this many words,
# so the voice starts before the whole sentence exists.
FIRST_CLAUSE_MIN_WORDS = 4

# ---------------------------------------------------------------------------
# Markdown and banned phrases
# ---------------------------------------------------------------------------

_MD_LINK = re.compile(r"\[([^\]]+)\]\([^)]*\)")
_MD_MARKS = re.compile(r"(\*\*|__|\*|`+|~~|#+\s*)")
_LIST_MARKER = re.compile(r"(^|\n)\s*(?:[-•*]|\d+[.)])\s+")
_EMOJI = re.compile("[\U0001f300-\U0001faff☀-➿️]")
_WS = re.compile(r"\s+")

# Whole sentences that are pure assistant filler: removed entirely.
_BANNED_SENTENCES = [
    re.compile(p, re.I)
    for p in (
        r"\bI (?:completely |totally )?understand how (?:frustrating|stressful|annoying|difficult)[^.!?]*[.!?]?",
        r"\bI'?m sorry (?:to hear|for the inconvenience)[^.!?]*[.!?]?",
        r"\bI apologi[sz]e for (?:the|any) inconvenience[^.!?]*[.!?]?",
        r"\b(?:Great|Good|Excellent) question[.!?]?",
        r"\bRest assured,?",
        r"\bThank you for (?:calling|your patience|reaching out)[^.!?]*[.!?]?",
    )
]

# Phrases cut out of a sentence; the rest of the sentence stays.
_BANNED_PHRASES = [
    re.compile(p, re.I)
    for p in (
        r"\bI'?d be (?:happy|glad|more than happy) to\b",
        r"\bI would be (?:happy|glad|more than happy) to\b",
        r"\bI'?m (?:happy|glad) to help(?: you)?(?: with that)?\b",
        r"\bcertainly\b",
        r"\babsolutely\b",
        r"\bof course\b",
        r"\bdefinitely\b",
    )
]

# "First," "Secondly," at a clause start: list talk.
_ORDINAL_OPENERS = re.compile(
    r"(^|(?<=[.!?]\s))(?:first(?:ly)?|second(?:ly)?|third(?:ly)?|lastly|finally|additionally|furthermore),\s*",
    re.I,
)


def strip_markdown(text: str) -> str:
    text = _MD_LINK.sub(r"\1", text)
    text = _LIST_MARKER.sub(r"\1", text)
    text = _MD_MARKS.sub("", text)
    text = _EMOJI.sub("", text)
    return text


def _tidy(text: str) -> str:
    text = _WS.sub(" ", text).strip()
    # Punctuation left dangling by a removal: " ," "!," ", ." and a leading comma.
    text = re.sub(r"\s+([,.!?;:])", r"\1", text)
    text = re.sub(r"([,;:])\s*([,.!?;:])", r"\2", text)
    text = re.sub(r"([.!?])[,;:]+", r"\1", text)
    text = re.sub(r"^[,;:.!?\s]+", "", text)
    text = re.sub(r"(?<=[.!?]\s)[,;:]\s*", "", text)
    # Capitalise each sentence start.
    text = re.sub(r"(?<![ap]\.m)(^|[.!?]\s+)([a-z])", lambda m: m.group(1) + m.group(2).upper(), text)
    return text


def strip_banned(text: str) -> str:
    for pattern in _BANNED_SENTENCES:
        text = pattern.sub(" ", text)
    for pattern in _BANNED_PHRASES:
        text = pattern.sub(" ", text)
    text = _ORDINAL_OPENERS.sub(lambda m: m.group(1), text)
    # "I'd be happy to help." leaves "help." behind; drop a lone verb sentence.
    text = re.sub(r"(^\s*|[.!?]\s+)(?:help|assist)(?: you)?(?: with that)?[.!?]", r"\1", text, flags=re.I)
    return _tidy(text)


# ---------------------------------------------------------------------------
# Numbers the way people say them
# ---------------------------------------------------------------------------

_ONES = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split()
_TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split()
_ORDINALS = {
    1: "first", 2: "second", 3: "third", 4: "fourth", 5: "fifth", 6: "sixth", 7: "seventh",
    8: "eighth", 9: "ninth", 10: "tenth", 11: "eleventh", 12: "twelfth", 13: "thirteenth",
    14: "fourteenth", 15: "fifteenth", 16: "sixteenth", 17: "seventeenth", 18: "eighteenth",
    19: "nineteenth", 20: "twentieth", 21: "twenty-first", 22: "twenty-second",
    23: "twenty-third", 24: "twenty-fourth", 25: "twenty-fifth", 26: "twenty-sixth",
    27: "twenty-seventh", 28: "twenty-eighth", 29: "twenty-ninth", 30: "thirtieth",
    31: "thirty-first",
}
_MONTHS = "January February March April May June July August September October November December".split()


def say_number(n: int) -> str:
    """0..999999 as words: 125 -> 'a hundred twenty-five' (how people say prices)."""
    if n < 0:
        return "minus " + say_number(-n)
    if n < 20:
        return _ONES[n]
    if n < 100:
        tens, ones = divmod(n, 10)
        return _TENS[tens] + (f"-{_ONES[ones]}" if ones else "")
    if n < 1000:
        hundreds, rest = divmod(n, 100)
        head = "a hundred" if hundreds == 1 else f"{_ONES[hundreds]} hundred"
        return head + (f" {say_number(rest)}" if rest else "")
    if n < 1_000_000:
        thousands, rest = divmod(n, 1000)
        head = "a thousand" if thousands == 1 else f"{say_number(thousands)} thousand"
        return head + (f" {say_number(rest)}" if rest else "")
    return " ".join(say_digits(str(n)).split())


def say_digits(digits: str) -> str:
    return " ".join(_ONES[int(d)] for d in digits if d.isdigit())


def say_house_number(n: int) -> str:
    """Street numbers in pairs: 1234 -> 'twelve thirty-four', 905 -> 'nine oh five'."""
    s = str(n)
    if n < 100:
        return say_number(n)
    if len(s) == 3:
        head, tail = s[0], s[1:]
        return f"{_ONES[int(head)]} " + (f"oh {_ONES[int(tail[1])]}" if tail[0] == "0" and tail != "00" else ("hundred" if tail == "00" else say_number(int(tail))))
    if len(s) == 4:
        head, tail = int(s[:2]), s[2:]
        if tail == "00":
            return f"{say_number(head)} hundred"
        if tail[0] == "0":
            return f"{say_number(head)} oh {_ONES[int(tail[1])]}"
        return f"{say_number(head)} {say_number(int(tail))}"
    return say_digits(s)


def say_time(hour: int, minute: int, meridiem: str | None) -> str:
    h12 = hour % 12 or 12
    words = say_number(h12)
    if minute:
        words += " " + (f"oh {_ONES[minute]}" if minute < 10 else say_number(minute))
    if meridiem:
        m = meridiem.lower().replace(".", "")
        words += f" {m[0]}.m."
    elif hour == 12 and not minute:
        words = "noon"
    return words


_TIME = re.compile(r"\b(\d{1,2}):(\d{2})\s*([aApP]\.?[mM]\.?)?(?=\W|$)")
_HOUR_MERIDIEM = re.compile(r"\b(\d{1,2})\s*([aApP]\.?[mM]\.?)(?=\W|$)")
_MONEY = re.compile(r"\$\s?(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{2}))?")
_PHONE = re.compile(r"(?<!\d)(?:\+?1[\s.-]?)?\(?(\d{3})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})(?!\d)")
_DATE = re.compile(r"\b(\d{1,2})/(\d{1,2})(?:/\d{2,4})?\b")
_ORDINAL_NUM = re.compile(r"\b(\d{1,2})(st|nd|rd|th)\b", re.I)
_PERCENT = re.compile(r"\b(\d{1,3})\s?%")
_ADDRESS = re.compile(
    r"\b(\d{1,5})(\s+(?:[NSEW]\.?\s+)?[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?\s+"
    r"(?:St|Street|Ave|Avenue|Rd|Road|Dr|Drive|Ln|Lane|Blvd|Boulevard|Ct|Court|Way|Pl|Place|Pkwy|Cir|Circle|Ter|Terrace)\b\.?)"
)
_STREET_ABBR = {
    "St": "Street", "Ave": "Avenue", "Rd": "Road", "Dr": "Drive", "Ln": "Lane",
    "Blvd": "Boulevard", "Ct": "Court", "Pl": "Place", "Pkwy": "Parkway", "Cir": "Circle",
    "Ter": "Terrace",
}
_PLAIN_INT = re.compile(r"(?<![\w.$])(\d{1,6})(?![\w:/%]|\.\d)")


def _money(m: re.Match) -> str:
    dollars = int(m.group(1).replace(",", ""))
    cents = int(m.group(2)) if m.group(2) else 0
    words = f"{say_number(dollars)} dollar" + ("" if dollars == 1 else "s")
    if cents:
        words += f" {say_number(cents)}"
    return words


def _address(m: re.Match) -> str:
    rest = m.group(2)
    for abbr, full in _STREET_ABBR.items():
        rest = re.sub(rf"\b{abbr}\b\.?", full, rest)
    return say_house_number(int(m.group(1))) + rest


def _date(m: re.Match) -> str:
    month, day = int(m.group(1)), int(m.group(2))
    if 1 <= month <= 12 and 1 <= day <= 31:
        return f"{_MONTHS[month - 1]} {_ORDINALS[day]}"
    return m.group(0)


def speak_numbers(text: str) -> str:
    text = _PHONE.sub(lambda m: f"{say_digits(m.group(1))}, {say_digits(m.group(2))}, {say_digits(m.group(3))}", text)
    text = _MONEY.sub(_money, text)
    text = _TIME.sub(lambda m: say_time(int(m.group(1)), int(m.group(2)), m.group(3)), text)
    text = _HOUR_MERIDIEM.sub(lambda m: say_time(int(m.group(1)), 0, m.group(2)), text)
    text = _DATE.sub(_date, text)
    text = _ORDINAL_NUM.sub(lambda m: _ORDINALS.get(int(m.group(1)), m.group(0)), text)
    text = _PERCENT.sub(lambda m: f"{say_number(int(m.group(1)))} percent", text)
    text = _ADDRESS.sub(_address, text)
    text = _PLAIN_INT.sub(lambda m: say_number(int(m.group(1))), text)
    return text


# ---------------------------------------------------------------------------
# Whole-text pass and helpers
# ---------------------------------------------------------------------------

_SAFETY = re.compile(
    r"\b(911|gas|carbon monoxide|smoke|fire|spark|sparking|burning|shock|electrocut|flood|leave the (?:house|home|building)|get out|evacuat|breaker|shut ?off|main valve)\w*",
    re.I,
)

_LEADING_ACK = re.compile(r"^(?:okay|ok|got it|alright|all right|sure|yeah|yep|mm-?hm|right|gotcha)[,.!]\s+(?=\S)", re.I)

YES_NO_WORDS = {
    "yes", "yeah", "yep", "yup", "no", "nope", "nah", "correct", "right", "sure", "okay",
    "ok", "uh-huh", "mhm", "mm-hmm", "that's right", "that's correct", "yes please", "no thanks",
    "no thank you", "yes it is", "no it's not", "it is", "it's not",
}

BACKCHANNEL_WORDS = {
    "mhm", "mm", "mmhm", "mm-hmm", "mm-hm", "uh-huh", "uh", "huh", "hm", "hmm", "um", "ok", "mmhm",
    "okay", "yeah", "yep", "yes", "right", "sure", "alright", "gotcha", "cool", "ah", "oh",
}


def words(text: str) -> list[str]:
    return [w for w in re.split(r"\s+", text.strip()) if re.search(r"\w", w)]


def word_count(text: str) -> int:
    return len(words(text))


def _norm(text: str) -> str:
    return re.sub(r"[^\w\s'-]", "", text.lower()).strip()


def is_yes_no(text: str) -> bool:
    t = _norm(text)
    return bool(t) and (t in YES_NO_WORDS or (word_count(t) <= 2 and t.split()[0] in {"yes", "yeah", "yep", "no", "nope"}))


def _squash(word: str) -> str:
    """'mhmm', 'mmmhm', 'hmmm', 'uh-huh' -> one spelling each."""
    w = word.strip("-").replace("-", "")
    w = re.sub(r"(.)\1+", r"\1", w)
    return {"mhm": "mhm", "mh": "mhm", "mm": "mm", "m": "mm", "hm": "hm", "uhuh": "uh-huh", "uhhuh": "uh-huh", "ok": "ok"}.get(w, w)


def is_backchannel(text: str) -> bool:
    """A caller's 'mhm' or 'yeah, okay' while the bot talks: not an interruption."""
    ws = [_squash(w) for w in _norm(text).split()]
    return 0 < len(ws) <= 2 and all(w in BACKCHANNEL_WORDS for w in ws)


def is_safety_line(text: str) -> bool:
    return bool(_SAFETY.search(text))


_CALLER_DANGER = re.compile(
    r"\b(smell(?:s|ing)? (?:like )?gas|gas (?:smell|leak)|carbon monoxide|co (?:alarm|detector)|smoke|on fire|fire|flames?|sparks?|sparking|burning smell|smells? (?:like )?burning)\b",
    re.I,
)
_DISCLOSURE = re.compile(r"\b(virtual assistant|an? (?:ai|automated) (?:assistant|system)|not a (?:real )?person)\b", re.I)


def caller_reports_danger(text: str) -> bool:
    """The local backstop (contract A5): gas, smoke, carbon monoxide or fire wording."""
    return bool(_CALLER_DANGER.search(text))


def is_disclosure(text: str) -> bool:
    """The honest "I'm a virtual assistant" answer: exempt from the cap."""
    return bool(_DISCLOSURE.search(text))


def trim_commas(text: str) -> str:
    """COMMA_TRIM experiment: drop commas the voice would pause on needlessly,
    keeping the ones between digits/number words and after a leading interjection."""
    return re.sub(r"(?<=[a-z]),(?= (?:and|but|so|then|or|because|if|when)\b)", "", text)


def clean_text_counted(text: str, comma_trim: bool = False) -> tuple[str, list[str]]:
    """clean_text plus the names of the rules that changed something."""
    rules = []
    a = strip_markdown(text)
    if a != text:
        rules.append("markdown")
    b = strip_banned(a)
    if _tidy(b) != _tidy(a):
        rules.append("banned_phrase")
    c = speak_numbers(b)
    if c != b:
        rules.append("spoken_numbers")
    if comma_trim:
        d = trim_commas(c)
        if d != c:
            rules.append("comma_trim")
        c = d
    return _tidy(c), rules


def clean_text(text: str) -> str:
    """Markdown, banned phrases and numbers: every rule except the length cap."""
    return clean_text_counted(text)[0]


def drop_leading_ack(text: str) -> str:
    """After an instant acknowledgement played, the reply shouldn't open with another."""
    rest = _LEADING_ACK.sub("", text)
    return _tidy(rest) if rest.strip() else text


def truncate_words(text: str, limit: int) -> str:
    """At most `limit` words, cut at the last comma inside the limit when there is one."""
    ws = text.split()
    kept = []
    count = 0
    for token in ws:
        if re.search(r"\w", token):
            count += 1
        if count > limit:
            break
        kept.append(token)
    out = " ".join(kept)
    comma = out.rfind(",")
    if comma > 0 and word_count(out[:comma]) >= max(4, limit // 2):
        out = out[:comma]
    out = out.rstrip(",;:- ")
    if out and out[-1] not in ".!?":
        out += "."
    return out


# ---------------------------------------------------------------------------
# Streaming shaper: tokens in, speakable chunks out
# ---------------------------------------------------------------------------

_ABBREV = re.compile(r"(?:\b(?:mr|mrs|ms|dr|st|ave|rd|blvd|ln|jr|sr|vs|etc|e\.g|i\.e|a\.m|p\.m|[a-z]))\.$", re.I)


def _find_boundary(buf: str, allow_comma: bool) -> int:
    """Index just past the first complete clause in buf, or -1. Needs the char after it."""
    for i, ch in enumerate(buf[:-1]):
        nxt = buf[i + 1]
        if ch in "!?" and nxt.isspace():
            return i + 1
        if ch == "." and nxt.isspace():
            if _ABBREV.search(buf[: i + 1]):
                continue
            return i + 1
        if allow_comma and ch in ",;—" and nxt.isspace():
            if word_count(buf[:i]) >= FIRST_CLAUSE_MIN_WORDS:
                return i + 1
    return -1


@dataclass
class TurnShaper:
    """One per call. feed() the model's tokens, then finish() at the end of a reply.

    Each returned string is a chunk ready for the voice. A chunk is only released
    once its clause is complete, so the first clause speaks as soon as it exists.
    `done` turns true once the cap is reached: the caller should stop generation.
    `rules` counts every drop or rewrite by rule name (never the text).
    """

    soft_cap: int = SOFT_WORD_CAP
    hard_cap: int = HARD_WORD_CAP
    max_sentences: int = MAX_SENTENCES
    prev_turn_ended_with_question: bool = False
    comma_trim: bool = False
    # Set per turn by the caller of the shaper.
    exempt: bool = False
    ack_played: bool = False
    rules: dict = field(default_factory=dict)

    _buf: str = ""
    _words: int = 0
    _sentences: int = 0
    _done: bool = False
    _held_question: str | None = None
    _emitted: list[str] = field(default_factory=list)
    _turn_soft: int = SOFT_WORD_CAP
    _turn_hard: int = HARD_WORD_CAP
    _turn_sentences: int = MAX_SENTENCES

    def start_turn(self, *, exempt: bool = False, ack_played: bool = False, long_ok: bool = False) -> None:
        """long_ok: the turn carries a tool result, offered times or a read-back (soft cap)."""
        self._buf = ""
        self._words = 0
        self._sentences = 0
        self._done = False
        self._held_question = None
        self._emitted = []
        self.rules = {}
        self.exempt = exempt
        self.ack_played = ack_played
        self._turn_soft = LONG_SOFT_CAP if long_ok else self.soft_cap
        self._turn_hard = LONG_HARD_CAP if long_ok else self.hard_cap
        self._turn_sentences = self.max_sentences + (1 if long_ok else 0)

    @property
    def done(self) -> bool:
        return self._done

    @property
    def spoken(self) -> str:
        return " ".join(self._emitted)

    @property
    def words_spoken(self) -> int:
        return self._words

    def _count(self, rule: str) -> None:
        self.rules[rule] = self.rules.get(rule, 0) + 1

    def feed(self, token: str) -> list[str]:
        if self._done:
            if token.strip():
                self._count("dropped_after_cap")
            return []
        self._buf += token
        out: list[str] = []
        while not self._done:
            first = not self._emitted and self._held_question is None
            cut = _find_boundary(self._buf, allow_comma=first)
            if cut < 0:
                break
            clause, self._buf = self._buf[:cut], self._buf[cut:].lstrip()
            out.extend(self._take(clause))
        # A run-on clause with no boundary: hard stop.
        if not self._done and not self.exempt and self._words + word_count(self._buf) > self._turn_hard:
            clause, self._buf = self._buf, ""
            out.extend(self._take(clause, force_end=True))
        return out

    def finish(self) -> list[str]:
        out: list[str] = []
        if not self._done and self._buf.strip():
            out.extend(self._take(self._buf, last=True))
        elif self._done and self._buf.strip():
            self._count("dropped_after_cap")
        self._buf = ""
        if self._held_question is not None:
            # Still held at the end, so it was the closing question of a second
            # question turn in a row: drop it.
            self._held_question = None
            self._count("closing_question_dropped")
        ended_q = bool(self._emitted) and self._emitted[-1].rstrip().endswith("?")
        self.prev_turn_ended_with_question = ended_q
        self._done = True
        return out

    def interrupt(self) -> None:
        """The caller cut in: what was spoken counts, the rest is gone."""
        self._buf = ""
        self._held_question = None
        self._done = True
        if self._emitted:
            self.prev_turn_ended_with_question = self._emitted[-1].rstrip().endswith("?")

    def _take(self, clause: str, *, last: bool = False, force_end: bool = False) -> list[str]:
        text, rules = clean_text_counted(clause, self.comma_trim)
        for r in rules:
            self._count(r)
        if not text:
            return []
        if self.ack_played and not self._emitted and self._held_question is None:
            stripped = drop_leading_ack(text)
            if stripped != text:
                self._count("leading_ack_dropped")
            text = stripped
        out: list[str] = []
        # A held question followed by more text wasn't closing after all.
        if self._held_question is not None:
            out.extend(self._emit(self._held_question))
            self._held_question = None
            if self._done:
                return out
        n = word_count(text)
        is_sentence_end = text.rstrip()[-1:] in ".!?"
        exempt = self.exempt or is_safety_line(text) or is_disclosure(text)
        # A safety line or the disclosure keeps its whole turn exempt.
        self.exempt = exempt
        if not exempt:
            if self._words + n > self._turn_hard or force_end:
                text = truncate_words(text, max(1, self._turn_hard - self._words))
                self._count("hard_cut")
                out.extend(self._emit(text))
                self._done = True
                return out
            if self._sentences >= self._turn_sentences:
                self._count("extra_sentence_dropped")
                self._done = True
                return out
        if text.endswith("?") and self.prev_turn_ended_with_question and (self._emitted or out):
            if last:
                self._count("closing_question_dropped")
                return out
            self._held_question = text
            return out
        out.extend(self._emit(text))
        if is_sentence_end:
            self._sentences += 1
        if not exempt and (self._words >= self._turn_soft and is_sentence_end or self._words >= self._turn_soft + 2):
            self._done = True
        return out

    def _emit(self, text: str) -> list[str]:
        self._words += word_count(text)
        self._emitted.append(text)
        return [text]


def shape_reply(
    text: str, *, prev_question: bool = False, exempt: bool = False, ack_played: bool = False, long_ok: bool = False
) -> str:
    """The whole reply through the shaper at once (tests, fixed lines)."""
    shaper = TurnShaper(prev_turn_ended_with_question=prev_question)
    shaper.start_turn(exempt=exempt, ack_played=ack_played, long_ok=long_ok)
    parts = shaper.feed(text + " ")
    parts += shaper.finish()
    return " ".join(parts)
