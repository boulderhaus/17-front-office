"""Reply-style enforcer: the text between the model and the voice.

Pure functions plus one small per-call state machine (TurnShaper). No Pipecat
imports here, so every rule is unit-tested on its own.

Rules (human-voice playbook, section 2):
- strip markdown, list markers and banned assistant phrases;
- a breath budget, not a truncator (voice v3): about 35 words soft, 45 hard, whole
  clauses only; the question (the turn's move) is always kept; safety lines, the
  disclosure and the goodbye are exempt;
- facts guard: a price, a clock time or day offer, or a coverage claim that no tool
  returned on this call is blocked before the voice;
- phrase ledger: an opening acknowledgement already used this call is dropped;
- numbers, times, prices and phone-style digit runs said the way people say them.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

# A breath, not a cap: a recap or an offer of two times fits; a run-on doesn't.
# Voice v8 (fix 5d): Otto held 69% of real call 10's talk time; turns are shorter.
SOFT_WORD_CAP = 26
HARD_WORD_CAP = 34
MAX_SENTENCES = 5
# Kept for callers that still pass long_ok (a tool result turn): same budget now.
LONG_SOFT_CAP = SOFT_WORD_CAP
LONG_HARD_CAP = HARD_WORD_CAP
# The first chunk of a turn may be cut at a comma once it has this many words,
# so the voice starts before the whole sentence exists.
FIRST_CLAUSE_MIN_WORDS = 3
# Voice v8 (fix 5a): no line under this many words goes to the voice on its own (backchannels excepted).
CLOSING_WORD_CAP = 30  # the recap and goodbye, about 12 s
MIN_UTTERANCE_WORDS = 5  # "I'll make a note." (4) stood alone on real call 10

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
# Voice v5: a house number before a street in any case ("101 main street"), and one
# the model wrote digit by digit ("1 0 1 Main Street"): said as a person says it,
# never left to the voice to guess from digits.
_STREET_SUFFIX = r"(?:street|st|avenue|ave|road|rd|drive|dr|lane|ln|boulevard|blvd|court|ct|way|place|pl|parkway|pkwy|circle|cir|terrace|ter|trail|trl|highway|hwy)"
_ADDRESS_LOOSE = re.compile(
    rf"(?<![\w.$,])(\d{{1,5}}|\d(?:[ -]\d){{1,4}})(\s+(?:[nsew]\.?\s+)?(?:[A-Za-z][A-Za-z'-]*\s+){{1,3}}?{_STREET_SUFFIX}\b\.?)",
    re.I,
)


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
    return say_house_number(int(re.sub(r"\D", "", m.group(1)))) + rest


def _date(m: re.Match) -> str:
    month, day = int(m.group(1)), int(m.group(2))
    if 1 <= month <= 12 and 1 <= day <= 31:
        return f"{_MONTHS[month - 1]} {_ORDINALS[day]}"
    return m.group(0)


def speak_numbers(text: str) -> str:
    text = re.sub(r"\b911\b", "nine one one", text)
    text = _PHONE.sub(lambda m: f"{say_digits(m.group(1))}, {say_digits(m.group(2))}, {say_digits(m.group(3))}", text)
    text = _MONEY.sub(_money, text)
    text = _TIME.sub(lambda m: say_time(int(m.group(1)), int(m.group(2)), m.group(3)), text)
    text = _HOUR_MERIDIEM.sub(lambda m: say_time(int(m.group(1)), 0, m.group(2)), text)
    text = _DATE.sub(_date, text)
    text = _ORDINAL_NUM.sub(lambda m: _ORDINALS.get(int(m.group(1)), m.group(0)), text)
    text = _PERCENT.sub(lambda m: f"{say_number(int(m.group(1)))} percent", text)
    text = _ADDRESS_LOOSE.sub(_address, text)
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


_LEAD_ACK_WORD = re.compile(
    r"^\s*(?:okay|ok|alright|all right|oh|ah|mm|mm-?hm|hmm|yeah|yep|sure|right|got it|gotcha|great|perfect|cool|thanks|thank you|no problem|sounds good)\b[,.!—-]*\s*",
    re.I,
)


def strip_opener_echo(text: str, opener: str) -> str:
    """Voice v5: the reply already began out loud with `opener` ("Oh, okay."): the
    model's own opening acknowledgement, or the opener's words again, never follow
    it ("Okay. Okay, so..." can't be spoken)."""
    t = text
    want = re.findall(r"[a-z']+", opener.lower())
    for _ in range(4):
        before = t
        words = re.findall(r"[a-z']+", t.lower())
        if want and words[: len(want)] == want:
            # The opener's words again, with or without punctuation.
            pattern = r"^\W*" + r"\W+".join(re.escape(w) for w in want) + r"\b[,.!—-]*\s*"
            t = re.sub(pattern, "", t, flags=re.I)
        m = _ACK_OPEN.match(t)
        if m:
            t = t[m.end():]
        else:
            t = _LEAD_ACK_WORD.sub("", t)
        if t == before:
            break
    return _tidy(t)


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


# Voice v6 (G4): a line that says nothing by itself ("Great." "No problem." "One last thing.").
_FILLER_LINE = re.compile(
    r"^\W*(?:great|no problem|no worries|okay|ok|alright|all right|perfect|sure|got it|gotcha|sounds good|awesome|cool|right|"
    r"(?:and |oh,? )?(?:one|just one) (?:last|more) thing|one quick (?:thing|question)|so|well|anyway|thanks|thank you)\W*$",
    re.I,
)
# A promise with nothing behind it ("Let me have the owner follow up on that on the callback").
_VAGUE_PROMISE = re.compile(
    r"\b(?:follow(?:-| )?up on (?:that|this|it)|look into (?:that|this|it)|circle back|get back to you on (?:that|this|it)|"
    r"(?:have|get) (?:the owner|him|her|them|someone|[A-Z][a-z]+) (?:to )?(?:follow(?:-| )?up|look into|check on) (?:that|this|it))\b",
    re.I,
)
_ANYTHING_ELSE = re.compile(r"\banything else\b", re.I)
_RECAP_LEAD = re.compile(r"^\W*(?:so|okay,? so|alright,? so|just to recap|to recap|so to recap|recap)\b", re.I)
_WH_START = re.compile(r"^(?:and |so |oh |okay,? )?(?:who|what|what's|when|where|which|how|is|are|do|does|can|could|would|will|should)\b", re.I)
_HOLD_PHRASE = re.compile(r"^(?:okay,? )?(?:one sec|just a sec|give me (?:one|a) sec|hang on|let me (?:check|look))\b[^.?!]*[.!]?$", re.I)
_QUOTED = re.compile(r"[\"“]([^\"”]+)[\"”]")
_CALLBACK = re.compile(r"\b(call (?:you )?back|call you (?:to|with|about)|give you a call|get back to you|reach out)\b", re.I)
_BYE = re.compile(r"\b(bye|goodbye|take care(?!\s+of)|have a (?:good|great|nice) (?:one|day|night|evening)|see you)\b", re.I)
CLOSING_CALLBACK = "The owner will call you back soon."
CLOSING_BYE = "Bye now."
# A nonverbal the voice performs (Cartesia sonic-3): let through once a call, only
# when the model wrote it. Any other [bracketed] cue is dropped.
LAUGHTER = "[laughter]"
_BRACKET_CUE = re.compile(r"\[[a-z ]{2,20}\]", re.I)


def emergency_callback(owner: str | None = None) -> str:
    who = (owner or "").strip() or "the owner"
    return f"{who[0].upper()}{who[1:]} has been alerted and will call you right back."


def closing_callback(owner: str | None = None) -> str:
    """The goodbye's callback promise: who calls, and why (the details are with them
    and the visit gets set up), with the owner's first name when there is one."""
    who = (owner or "").strip() or "the owner"
    return f"{who[0].upper()}{who[1:]} gets your details now and will call you to set it up."


_EXPECTS_RULES = [
    ("address", re.compile(r"\b(?:address|street|where(?:'s| is| are)? (?:you|it|the house|the home|this|that|you live|am i sending)|whereabouts|what city|which city)\b", re.I)),
    ("name", re.compile(r"\b(?:your name|who am i speaking|who's calling|first name|last name|spell)\b", re.I)),
    ("time", re.compile(r"\b(?:when|what time|what day|which (?:day|window|time|one)|morning|afternoon|works (?:best|better|for you)|day is best)\b", re.I)),
]
_PHONE_WORD = re.compile(r"\b(?:phone|number)\b", re.I)
_WH = re.compile(r"\b(?:what|what's|when|where|where's|which|who|whose|how)\b", re.I)
_ASK_FOR = re.compile(
    r"^(?:\w+,\s*)?(?:(?:can|could|may) i (?:get|have|grab|take)|(?:can|could|would) you (?:give|tell|spell|share|read|say))\b", re.I
)
_YES_NO_START = re.compile(r"^(?:\w+,\s*)?(?:is|are|was|were|do|does|did|can|could|will|would|should|have|has|any)\b", re.I)


def expects_for_question(question: str) -> str:
    """What a question the agent just asked waits for, from its own words: the
    end-of-turn timing (A3) and the turn log's `expects` follow what was really asked.
    A question with a wh-word, or one asking for a day, time, address or name, is
    never yes_no (a short timer cut callers off mid-answer); a request for a number
    ("Can you give me your phone number?") waits for a phone number."""
    tail = re.split(r"(?<=[.!])\s+", question.strip())[-1]
    kind = next((k for k, pattern in _EXPECTS_RULES if pattern.search(tail)), None)
    wh = bool(_WH.search(tail))
    if kind:
        return kind
    if _PHONE_WORD.search(tail) and (wh or _ASK_FOR.match(tail)):
        return "phone"
    if wh or " or " in tail.lower():
        return "free"
    if _ASK_FOR.match(tail):
        return "free"
    if _YES_NO_START.match(tail):
        return "yes_no"
    return "phone" if _PHONE_WORD.search(tail) else "free"


def pick_variant(result: dict, used: set[str]) -> str | None:
    """A tool result's `say` line: one of its `say_variants` not yet said this call
    (so a second lookup doesn't sound canned), else `say`."""
    variants = [v for v in (result.get("say_variants") or []) if isinstance(v, str) and v.strip()]
    say = result.get("say") if isinstance(result.get("say"), str) else None
    pool = [v for v in variants if v not in used] or variants
    if pool:
        import random

        choice = random.choice(pool)
    else:
        choice = say
    if choice:
        used.add(choice)
    return choice.strip() if choice else None


_BAD_NEWS = re.compile(
    r"\b(?:sorry|nothing(?:'s| is)? (?:open|showing)|no open|can't|cannot|outside (?:our|the)|unfortunately|full)\b", re.I
)


def emotion_for(text: str, *, emergency: bool = False, closing: bool = False, greeting: bool = False) -> str | None:
    """PROSODY=on: a Cartesia emotion for one utterance, consistent with its words
    (the docs warn a tag that contradicts the text does nothing good)."""
    if emergency or is_safety_line(text):
        return "calm"
    if _BAD_NEWS.search(text):
        return "sympathetic"
    if closing or greeting:
        return "content"
    return None


def question_from_hint(hint: str | None) -> str | None:
    """The server's next step, e.g. 'next, ask the caller: "Is the water off?"',
    as a line the agent can say: the quoted question, or the hint itself if it
    already is one."""
    if not hint:
        return None
    m = _QUOTED.search(hint)
    text = (m.group(1) if m else hint).strip()
    if not text.endswith("?"):
        return None
    return text[0].upper() + text[1:]


# ---------------------------------------------------------------------------
# Facts guard and phrase ledger (voice v3)
# ---------------------------------------------------------------------------

_WORD_HOURS = {w: i for i, w in enumerate("zero one two three four five six seven eight nine ten eleven twelve".split())}
_STREET_WORDS = (
    r"street|st|lane|ln|ave|avenue|road|rd|drive|dr|way|court|ct|place|pl|boulevard|blvd|circle|cir|terrace|ter|"
    r"trail|trl|parkway|pkwy|highway|hwy|plaza|square|sq|loop|row|pike|alley|crescent|run|path|point|landing"
)
_MER = r"(a\.?\s?m\.?|p\.?\s?m\.?|in the morning|in the afternoon|in the evening|at night)"
_CLOCK_DIGIT = re.compile(rf"\b(\d{{1,2}})(?::(\d{{2}}))?\s*{_MER}(?=\W|$)", re.I)
# "at 8", "between 8 and 10": a time, unless it's a house number ("at 12 Elm Place").
_CLOCK_AT = re.compile(
    rf"\b(?i:at|around|by|between|from)\s+(\d{{1,2}})(?::(\d{{2}}))?\b(?!\s*(?:(?:[A-Z][a-z]+|[a-z]+)\s+)?(?:{_STREET_WORDS}|minutes?|mins?|days?|years?|weeks?|hours?|percent)\b)(?!\s+[A-Z][a-z])"
)
_WORD_MIN = {"thirty": 30, "fifteen": 15, "forty-five": 45, "forty five": 45, "o'clock": 0}
_CLOCK_WORD = re.compile(
    rf"\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?:[\s-]+(thirty|fifteen|forty[\s-]five|o'clock))?\s+{_MER}", re.I
)
_DAYS = r"today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday"
_DAY_WORD = re.compile(rf"\b({_DAYS})\b", re.I)
_DAY_OFFER = re.compile(
    rf"\b(?:i've got|i have|i can do|we can do|we have|there's|how about|opening|openings|open|available|can (?:come|get someone)|come out|get (?:someone|dale|him|her) out|send (?:someone|a tech))\b[^.?!]{{0,40}}\b({_DAYS})\b",
    re.I,
)
_COVERAGE = re.compile(r"\b(?:we (?:do )?cover|in our (?:service )?area|we (?:go|get) out (?:there|that way)|we service|we serve|we come out to)\b", re.I)
_NEGATED = re.compile(r"\b(?:not|n't|might be outside|outside|can't confirm|isn't one)\b", re.I)
# Never a dispatch the server didn't make ("Dale's on his way").
# Voice v8 (fix 1): qualitative claims carry no entity to check ("Calendar's wide open on
# my end" shipped on real call 10). A sentence in a claim class needs a tool fact of its
# class on this call, else it is dropped (and logged, so the lexicon grows).
_AVAILABILITY = re.compile(
    r"\b(?:wide open|(?:calendar|schedule|day|week|morning|afternoon|tomorrow|today)(?:'s| is| looks| looking)?(?: pretty| fairly| totally| completely| mostly| pretty much)? (?:open|free|clear|empty|light|packed|full|slammed)"
    r"|open(?:ings?)? (?:slots?|times?|spots?)|(?:any|some|plenty of|lots of|a few|no) (?:openings?|slots?|availability|open spots?)"
    r"|(?:we're|we are|he's|she's|they're|[A-Z][a-z]+ is|[A-Z][a-z]+'s)(?: pretty| fairly| totally| completely| mostly| pretty much)? (?:available|free|booked up|fully booked|slammed|wide open)"
    r"|(?:have|got|has) (?:a |an )?(?:slot|opening|spot|time) (?:open|free|available)|booked up|fully booked|nothing (?:open|available)|availability (?:is|looks))\b",
    re.I,
)
_NEGATIVE_AVAILABILITY = re.compile(r"\b(?:booked up|fully booked|slammed|packed|full|nothing (?:open|available)|no (?:openings?|slots?|availability|open spots?))\b", re.I)
_PRICE_CLAIM = re.compile(
    r"\b(?:(?:the |a |our )?(?:service |trip |diagnostic |call-?out |visit )?(?:fee|charge|cost|price|rate) (?:is|would be|runs|will be|starts)"
    r"|(?:it|that|this)(?:'ll| will| would|'d)? (?:cost|run you)|costs? (?:about|around|roughly)|free of charge|no charge for)\b",
    re.I,
)
_COMMITMENT = re.compile(
    r"\b(?:we'?ll be (?:there|out)|expect (?:us|him|her|them|someone|a tech)\b(?! to call)|(?:someone|a tech|he|she|they|[A-Z][a-z]+) (?:will|'ll|can) (?:be (?:there|out)|come (?:out|by)) (?:today|tonight|tomorrow|this|at|by|around|in)"
    r"|(?:you're|you are) (?:all )?(?:booked|scheduled|on the schedule))\b",
    re.I,
)
_DISPATCH = re.compile(r"\b(?:on (?:his|her|their|the|my) way|heading (?:over|out) (?:now|right now)|will be there (?:soon|shortly|in))\b", re.I)


def _mer(text: str | None) -> str | None:
    if not text:
        return None
    t = text.lower()
    return "am" if t.startswith("a") or "morning" in t else "pm"


def times_in(text: str) -> set[tuple[int, int, str | None]]:
    """Clock times said in text, as (hour 1-12, minute, am/pm or None)."""
    out: set[tuple[int, int, str | None]] = set()
    for m in _CLOCK_DIGIT.finditer(text):
        out.add((int(m.group(1)) % 12 or 12, int(m.group(2) or 0), _mer(m.group(3))))
    for m in _CLOCK_WORD.finditer(text):
        minute = _WORD_MIN.get((m.group(2) or "").lower().replace("-", " ").replace("forty five", "forty five"), 0)
        if (m.group(2) or "").lower().startswith("forty"):
            minute = 45
        out.add((_WORD_HOURS[m.group(1).lower()] % 12 or 12, minute, _mer(m.group(3))))
    for m in _CLOCK_AT.finditer(text):
        h = int(m.group(1))
        if 1 <= h <= 12 and not any(t[0] == h for t in out):
            out.add((h, int(m.group(2) or 0), None))
    return out


def _time_allowed(t: tuple[int, int, str | None], allowed: set[tuple[int, int, str | None]]) -> bool:
    h, mi, mer = t
    return any(h == a and mi == b and (mer is None or c is None or mer == c) for a, b, c in allowed)


_NUM_WORDS = {w: i for i, w in enumerate("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split())}
_NUM_WORDS.update({w: 10 * i for i, w in enumerate("_ _ twenty thirty forty fifty sixty seventy eighty ninety".split()) if w != "_"})


def words_to_int(text: str) -> int | None:
    """'two hundred' -> 200, 'a hundred twenty-five' -> 125, 'eighty-nine' -> 89."""
    total, current, seen = 0, 0, False
    for w in re.findall(r"[a-z]+", text.lower()):
        if w in ("a", "and") and not seen:
            current = 1 if w == "a" else current
            continue
        if w in _NUM_WORDS:
            current += _NUM_WORDS[w]
            seen = True
        elif w == "hundred":
            current = max(current, 1) * 100
            seen = True
        elif w == "thousand":
            total += max(current, 1) * 1000
            current = 0
            seen = True
        elif w == "and":
            continue
        else:
            total, current, seen = 0, 0, False
    return total + current if seen else None


_MONEY_DIGITS = re.compile(r"\$\s?(\d[\d,]*)(?:\.\d+)?|\b(\d[\d,]*)(?:\.\d+)?\s*(?:dollars?|bucks)\b", re.I)
_MONEY_WORDS = re.compile(r"\b((?:(?:a|and|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)[\s-]+)+)(?:dollars?|bucks)\b", re.I)
_MONEY_RE = re.compile(rf"{_MONEY_DIGITS.pattern}|{_MONEY_WORDS.pattern}", re.I)


def amounts_in(text: str) -> set[int]:
    out = {int((m.group(1) or m.group(2)).replace(",", "")) for m in _MONEY_DIGITS.finditer(text)}
    for m in _MONEY_WORDS.finditer(text):
        n = words_to_int(m.group(1))
        if n is not None:
            out.add(n)
    return out


_SUFFIX = {"st": "street", "ave": "avenue", "rd": "road", "dr": "drive", "ln": "lane", "blvd": "boulevard", "ct": "court",
           "pl": "place", "pkwy": "parkway", "cir": "circle", "ter": "terrace", "hwy": "highway", "trl": "trail", "sq": "square"}
_STREET_NAME = re.compile(rf"\b([A-Za-z][a-z]+)\s+({_STREET_WORDS})\b\.?", re.I)


_NOT_STREET_NAMES = frozenset(
    "the a an your my our his her their its that this these those on at in off best better good easy quick fast "
    "other another any each every either one same right wrong long short half all no some which what whose that's "
    "first last next only whole own new old nice great safe usual normal regular same".split()
)


def streets_in(text: str) -> set[str]:
    """"birch lane" for every street named in text (suffixes spelled out)."""
    out = set()
    for m in _STREET_NAME.finditer(text):
        name, suffix = m.group(1).lower(), m.group(2).lower()
        # Plain words before "way", "place", "court" are not street names ("Best way to reach you", gate run).
        if name in _NOT_STREET_NAMES:
            continue
        out.add(f"{name} {_SUFFIX.get(suffix, suffix)}")
    return out


def _hours_in(text: str) -> set[int]:
    return {h % 12 for h, _m, _mer in times_in(text)}


@dataclass
class FactBook:
    """What this call's tools returned (and the caller said): the only facts the
    voice may state. Fed by the session as tool results and caller lines come in."""

    tool_text: str = ""
    caller_text: str = ""
    covered: bool = False
    times_offered: bool = False
    # Voice v8: what the calendar really said on this call, and whether a booking or price came back.
    calendar_empty: bool = False
    booked: bool = False
    priced: bool = False

    def add_tool(self, name: str, result: dict) -> None:
        import json as _json

        self.tool_text += " " + _json.dumps(result)
        status = str(result.get("status", ""))
        if name == "check_service_area" and status == "covered":
            self.covered = True
        if name in ("check_availability", "book_slot") and (result.get("slots") or result.get("windows") or status in ("available", "booked", "confirmed")):
            self.times_offered = True
        if name == "check_availability" and not result.get("slots") and "nothing open" in str(result.get("message", "")).lower():
            self.calendar_empty = True
        if name == "book_slot" and status == "confirmed":
            self.booked = True
        if name == "get_approved_answer" and amounts_in(_json.dumps(result)):
            self.priced = True

    def add_caller(self, text: str) -> None:
        self.caller_text += " " + text

    def violation(self, text: str) -> str | None:
        """The rule a clause breaks, or None. Checked on the model's raw words."""
        said = amounts_in(text)
        if said and not said <= amounts_in(self.tool_text):
            return "fact_price"
        allowed = times_in(self.tool_text) | times_in(self.caller_text)
        times = times_in(text)
        if times and not all(_time_allowed(t, allowed) for t in times):
            return "fact_time"
        if times:
            # A returned "8 AM tomorrow" is not "8 AM Thursday".
            known_days = {d.lower() for d in _DAY_WORD.findall(self.tool_text + " " + self.caller_text)}
            if any(d.lower() not in known_days for d in _DAY_WORD.findall(text)):
                return "fact_day"
        m = _DAY_OFFER.search(text)
        if m and not self.times_offered and m.group(1).lower() not in self.caller_text.lower():
            return "fact_day"
        if _COVERAGE.search(text) and not _NEGATED.search(text) and not self.covered:
            return "fact_coverage"
        if _DISPATCH.search(text):
            return "fact_dispatch"
        if _AVAILABILITY.search(text):
            # Open times only after a look that returned them; "booked up" only after one that returned none.
            if _NEGATIVE_AVAILABILITY.search(text) and not _AVAILABILITY.search(_NEGATIVE_AVAILABILITY.sub("", text)):
                if not self.calendar_empty:
                    return "fact_availability"
            elif not self.times_offered:
                return "fact_availability"
        if _PRICE_CLAIM.search(text) and not self.priced:
            return "fact_price"
        if _COMMITMENT.search(text) and not self.booked:
            return "fact_commitment"
        # Never an address the caller didn't give (a small model once made one up).
        if not streets_in(text) <= streets_in(self.caller_text + " " + self.tool_text):
            return "fact_address"
        return None


_ACK_OPEN = re.compile(
    r"^((?:oh|ah|mm|hmm|um|okay|ok|alright|all right|got it|gotcha|sure|perfect|great|awesome|sounds good|no problem|yeah|yep|right|cool|nice|thanks|thank you|oh no|oh wow)"
    r"(?:[ ,]+(?:okay|ok|yeah|yep|got it|gotcha|so|well|great|perfect|thanks|then|no|sure|alright|good))*)\s*[,.!—-]+\s*",
    re.I,
)


# Not speech: a long digit run or run-on token, or the model echoing its own notes
# (a small model once read the STATE note out as its reply on the harness).
# The safety instruction itself: leave, get out, call 911 or the gas company.
_SAFETY_INSTRUCTION = re.compile(
    r"\b(?:leave (?:the|your) (?:house|home|building|place)|get (?:everyone )?out|evacuat\w*|call (?:9[\s-]?1[\s-]?1|nine one one)|9[\s-]?1[\s-]?1|nine one one|gas (?:utility|company))\b",
    re.I,
)
def _is_echo(reply: str, caller: str) -> bool:
    """The reply is only the caller's own words said back ("One small dog.")."""
    r = re.findall(r"[a-z0-9']+", reply.lower())
    c = set(re.findall(r"[a-z0-9']+", caller.lower()))
    return len(r) >= 2 and all(w in c for w in r)


_SELF_PREFERENCE = re.compile(r"\b(?:works? (?:best |better )?for me|i'?d (?:go with|pick|suggest|recommend)|my (?:pick|preference)|i prefer)\b", re.I)
_GARBAGE = re.compile(
    r"[\u0370-\u1fff\u2e80-\uffff]|\d{9,}|[^\s]{30,}|\bSTATE\b|for you only|never read (?:it )?out|office notes|\b(?:Known|Open|Goal|Still open|Already said|Move on next)\s*:",
    re.I,
)


_GOAL_QUESTIONS = [
    ("name", re.compile(r"\b(?:your name|who (?:am i|do i have)|(?:name|put this) under|who'?s calling|and you are)\b", re.I)),
    ("callback", re.compile(r"\b(?:number|reach you|call you back on|best way to reach)\b", re.I)),
    ("address", re.compile(r"\b(?:address|what street|which street|what town|which town|what city|which city|zip|where (?:is|are) (?:the house|you|the home|it)|where'?s the (?:house|place|home))\b|\b(?:town|city) is (?:that|it) in\b", re.I)),
    ("problem", re.compile(r"\b(?:what'?s going on|what seems to be|what'?s the (?:problem|issue)|what happened)\b", re.I)),
]


def question_goal(question: str) -> str | None:
    """The intake goal a question asks for (voice v8, fix 2), or None."""
    for goal, pattern in _GOAL_QUESTIONS:
        if pattern.search(question):
            return goal
    return None


def _norm_phrase(text: str) -> str:
    return re.sub(r"[^a-z' ]", "", text.lower()).strip()


@dataclass
class PhraseLedger:
    """Opening acknowledgements and opening frames this call has used (voice v3).
    Fed to the model each turn as "already said"; an opening acknowledgement that
    repeats one is dropped before the voice."""

    acks: list[str] = field(default_factory=list)
    openings: list[str] = field(default_factory=list)
    lines: list[str] = field(default_factory=list)
    last_reply: str = ""

    def opening_ack(self, text: str) -> tuple[str | None, str]:
        m = _ACK_OPEN.match(text)
        if not m:
            return None, text
        # Keyed on the opening interjection itself: "Oh," "Oh yeah," and "Oh, perfect,"
        # are the same frame to a listener (three of one call's turns opened with "Oh").
        words = _norm_phrase(m.group(1)).split()
        key = " ".join(words[:2]) if words[:2] == ["got", "it"] else words[0]
        return key, text[m.end():]

    def note_opening(self, text: str) -> None:
        words = _norm_phrase(text).split()[:3]
        if len(words) >= 2:
            frame = " ".join(words)
            if frame not in self.openings:
                self.openings.append(frame)

    def repeats_last_reply(self, chunk: str) -> bool:
        """The first piece of a reply says again what the last reply opened with
        (a second pass after a reply that made no move started over)."""
        a, b = _norm_phrase(chunk).split(), _norm_phrase(self.last_reply).split()
        n = min(3, len(a))
        return n >= 2 and a[:n] == b[:n]

    def note_line(self, text: str) -> None:
        """A whole line said word for word (a fast-path result, a clip): not again."""
        t = text.strip()
        if t and t not in self.lines:
            self.lines.append(t)

    def already_said(self, limit: int = 12) -> list[str]:
        out = [f'"{a}"' for a in self.acks] + [f'"{o} ..."' for o in self.openings] + [f'"{l}"' for l in self.lines]
        return out[-limit:]


_CONTENT_STOP = set(
    "the a an and or but so to of in on at for with is it it's that this you your i i'm me my we our they them be are was were do does did "
    "have has had just yeah yes no okay ok oh um uh well can could would will what what's when where how who which there here then got "
    "get let me us not don't hi hey thanks thank".split()
)


def content_words(text: str) -> set[str]:
    return {w for w in re.findall(r"[a-z']{3,}", text.lower()) if w not in _CONTENT_STOP}


def shares_content(reply: str, caller: str) -> bool:
    """Does the reply reuse a content word of the caller's last turn (logged, not enforced)."""
    return bool(content_words(reply) & content_words(caller))


@dataclass
class TurnShaper:
    """One per call. feed() the model's tokens, then finish() at the end of a reply.

    Each returned string is a chunk ready for the voice. A chunk is only released
    once its clause is complete, so the first clause speaks as soon as it exists.

    Voice v3: a guardrail, not a truncator. Whole clauses within a breath budget
    (about 35 words soft, 45 hard); past it, middle sentences go but a question (the
    turn's move) is always kept, and a reply is never cut mid-thought. Saying the
    question ends the turn (`done`). Nothing is ever appended in the server's words:
    a reply with no move is reported (`made_move`) and the session asks the model
    again. Safety lines, the disclosure and the goodbye are exempt from the budget;
    the goodbye is completed (callback promise once a call, bye) as one utterance.
    The facts guard blocks a clause with a price, time or coverage no tool returned;
    the ledger drops an opening acknowledgement already used this call.
    `rules` counts every drop or rewrite by rule name (never the text).
    """

    soft_cap: int = SOFT_WORD_CAP
    hard_cap: int = HARD_WORD_CAP
    max_sentences: int = MAX_SENTENCES
    prev_turn_ended_with_question: bool = False
    comma_trim: bool = False
    # Set per turn by the caller of the shaper.
    exempt: bool = False
    _base_exempt: bool = False
    ack_played: bool = False
    closing: bool = False
    owner: str | None = None
    allow_laughter: bool = False
    rules: dict = field(default_factory=dict)
    laughed: bool = False
    facts: FactBook | None = None
    ledger: PhraseLedger | None = None
    # The callback promise was said on this call already (it is said once).
    callback_said: bool = False
    # The call is an emergency: the goodbye's callback is the emergency one.
    emergency: bool = False
    # The caller's last line: a reply that only says it back is not a reply (T6c).
    last_caller: str = ""
    # Voice v5: the opener that already played this turn ("Oh, okay."), set by the enforcer.
    opener: str = ""
    # Voice v8, set per reply by the enforcer: questions for these goals are already
    # answered (fix 2), and the callback line to use when a claim is dropped (fix 1).
    filled_goals: tuple = ()
    callback_line: str = ""
    # Voice v6 (G4), set per reply by the enforcer from the call's state:
    anything_else_asked: bool = False  # "anything else?" was asked already this call
    own_questions_open: bool = False  # the shop's own questions come before the wrap-up
    no_recap: bool = False  # nothing was booked: the close says what happens next, no recap
    known_snippets: tuple = ()  # the caller's details on record, for spotting a recap

    _buf: str = ""
    _words: int = 0
    _sentences: int = 0
    _done: bool = False
    _over_cap: bool = False
    _asked: bool = False
    _held_bye: str | None = None
    _skip_sentence: bool = False
    _post_tool: bool = False
    _emitted: list[str] = field(default_factory=list)
    _turn_soft: int = SOFT_WORD_CAP
    _turn_hard: int = HARD_WORD_CAP
    _turn_sentences: int = MAX_SENTENCES
    _address_said: bool = False
    _piece_open: bool = False
    _filler: str = ""
    _claim_dropped: bool = False
    _short: str = ""
    dropped: list = field(default_factory=list)

    def start_turn(
        self,
        *,
        exempt: bool = False,
        ack_played: bool = False,
        long_ok: bool = False,
        closing: bool = False,
        pending_question: str | None = None,
    ) -> None:
        """long_ok: the turn carries a tool result. closing: this reply is the goodbye.
        pending_question is accepted for older callers and ignored: the server's
        words are never appended (voice v3)."""
        self._buf = ""
        self._words = 0
        self._sentences = 0
        self._done = False
        self._over_cap = False
        self._asked = False
        self._held_bye = None
        self._skip_sentence = False
        self._post_tool = long_ok
        self._emitted = []
        self._address_said = False
        self._piece_open = False
        self._filler = ""
        self._claim_dropped = False
        self._short = ""
        self.dropped = []
        self.opener = ""
        self.rules = {}
        self.exempt = exempt or closing
        self._base_exempt = self.exempt
        self.closing = closing
        self.ack_played = ack_played
        self._turn_soft = self.soft_cap
        self._turn_hard = self.hard_cap
        self._turn_sentences = self.max_sentences

    @property
    def done(self) -> bool:
        return self._done

    @property
    def spoken(self) -> str:
        return " ".join(self._emitted)

    @property
    def words_spoken(self) -> int:
        return self._words

    @property
    def asked(self) -> bool:
        return self._asked

    @property
    def made_move(self) -> bool:
        """The reply moved the call on by itself: a question, the goodbye or a safety line."""
        return self._asked or (self.closing and bool(self._emitted)) or (self.exempt and bool(self._emitted))

    def _count(self, rule: str) -> None:
        self.rules[rule] = self.rules.get(rule, 0) + 1

    def feed(self, token: str) -> list[str]:
        if self._done:
            if token.strip():
                self._count("dropped_after_question")
            return []
        self._buf += token
        out: list[str] = []
        while not self._done:
            first = not self._emitted
            cut = _find_boundary(self._buf, allow_comma=first)
            if cut < 0:
                break
            clause, self._buf = self._buf[:cut], self._buf[cut:].lstrip()
            out.extend(self._take(clause))
        # A run-on with no boundary at all: cut at the hard budget, keep listening
        # for a question.
        if not self._done and not self.exempt and word_count(self._buf) > self._turn_hard:
            clause, self._buf = self._buf, ""
            out.extend(self._take(clause, force_cut=True))
        return out

    def _is_recap(self, text: str) -> bool:
        """A sentence listing two or more of the caller's details back ("So a slow kitchen
        faucet drip, one small dog.")."""
        words = set(re.findall(r"[a-z']{3,}", text.lower()))
        hits = 0
        for snippet in self.known_snippets:
            mine = [w for w in re.findall(r"[a-z']{3,}", str(snippet).lower()) if w not in _CONTENT_STOP]
            if mine and sum(1 for w in mine if w in words) >= min(2, len(mine)):
                hits += 1
        return hits >= 2 or (hits >= 1 and bool(_RECAP_LEAD.match(text)) and word_count(text) >= 6)

    def take_first_piece(self, min_words: int = 4) -> list[str]:
        """Voice v5: the first words of a reply when the model is slow to reach a clause
        boundary: up to the last whole word, if they are a plain fragment (no digits, a
        price or a question, which need their whole clause for the facts guard and the
        voice's intonation). Nothing when a piece was already spoken."""
        if self._done or self._emitted:
            return []
        buf = self._buf
        cut = buf.rstrip().rfind(" ")
        if cut <= 0 or not buf[cut:].strip():
            return []
        head = buf[:cut]
        if word_count(head) < min_words or re.search(r"[\d$%]", head) or _WH_START.match(head.strip()):
            return []
        self._buf = buf[cut:].lstrip()
        self._count("first_piece_early")
        out = self._take(head.rstrip())
        self._piece_open = bool(out)
        return out

    def finish(self, *, continues: bool = False) -> list[str]:
        """continues: the reply goes on after a tool call, so it isn't over yet
        (no goodbye completed)."""
        out: list[str] = []
        if not self._done and self._buf.strip():
            out.extend(self._take(self._buf))
        self._buf = ""
        if self._claim_dropped and not self.callback_said and self.callback_line and not self.closing:
            # Voice v8 (fix 1): a dropped claim's move is the owner's call-back, with the reason.
            self._count("claim_fallback_callback")
            out.extend(self._emit(self.callback_line, hold=False))
        if self._short:
            # A short line nothing followed: it goes out on its own after all.
            short, self._short = self._short, ""
            self._emitted.pop() if self._emitted and self._emitted[-1] == short else None
            self._words -= word_count(short)
            out.extend(self._emit_final_short(short))
        if self._filler:
            # A reply that was only "Great." (or ended on one) says nothing: it goes.
            self._count("filler_only_dropped")
            self._filler = ""
        if self.closing and (self._emitted or self._held_bye) and not continues:
            # Only a reply that says something is the goodbye (a tool-call-only
            # response isn't); complete it if the model left a part out, as one
            # utterance with the bye last.
            out.extend(self._complete_goodbye())
        elif self.closing and self._held_bye:
            out.extend(self._emit(self._held_bye))
        self.prev_turn_ended_with_question = self._asked or (bool(self._emitted) and self._emitted[-1].rstrip().endswith("?"))
        self._done = True
        if self.ledger is not None and self._emitted:
            self.ledger.last_reply = self.spoken
        return out

    def interrupt(self) -> None:
        """The caller cut in: what was spoken counts, the rest is gone."""
        self._buf = ""
        self._done = True
        if self._emitted:
            self.prev_turn_ended_with_question = self._emitted[-1].rstrip().endswith("?")

    def _emit_final_short(self, text: str) -> list[str]:
        self._words += word_count(text)
        self._emitted.append(text)
        return [text]

    def _complete_goodbye(self) -> list[str]:
        said = f"{self.spoken} {self._held_bye or ''}"
        parts: list[str] = []
        # A goodbye that already says what happens next in its own words ("Dale will
        # see you tomorrow at one") gets no callback promise on top of it.
        if not _CALLBACK.search(said) and not self.callback_said and word_count(said) < 10:
            self._count("goodbye_callback_added")
            parts.append(emergency_callback(self.owner) if self.emergency else closing_callback(self.owner))
        if self._held_bye:
            parts.append(self._held_bye)
            self._held_bye = None
        elif not _BYE.search(said):
            self._count("goodbye_bye_added")
            parts.append(CLOSING_BYE)
        return self._emit(" ".join(parts), hold=False) if parts else []

    def _cues(self, clause: str) -> str:
        """[laughter] once a call (when the voice can do it); every other bracket cue goes."""

        def keep(m: re.Match) -> str:
            if m.group(0).lower() == LAUGHTER and self.allow_laughter and not self.laughed:
                self.laughed = True
                self._count("laughter_kept")
                return LAUGHTER
            self._count("cue_dropped")
            return ""

        return _BRACKET_CUE.sub(keep, clause) if "[" in clause else clause

    def _take(self, clause: str, *, force_cut: bool = False) -> list[str]:
        cued = self._cues(clause)
        raw = strip_markdown(cued)
        if _GARBAGE.search(raw):
            # A long digit run or a run-on token is not speech (seen from the model on a tool turn).
            self._count("garbage_dropped")
            return []
        text, rules = clean_text_counted(cued, self.comma_trim)
        for r in rules:
            self._count(r)
        if not text:
            return []
        continues, self._piece_open = self._piece_open, False
        if self._emitted and (continues or self._emitted[-1].rstrip().endswith((",", ";", "—"))) and raw.lstrip()[:1].islower():
            # The rest of a sentence the first chunk began: not a new sentence.
            text = text[0].lower() + text[1:]
        # The get-out-and-call-911 instruction is never dropped, trimmed or de-duplicated.
        safety_here = bool(_SAFETY_INSTRUCTION.search(text))
        if self.ack_played and not self._emitted and not safety_here:
            stripped = drop_leading_ack(text)
            if stripped != text:
                self._count("leading_ack_dropped")
            text = stripped
        if self.opener and not self._emitted and not safety_here:
            stripped = strip_opener_echo(text, self.opener)
            if stripped != text:
                self._count("opener_echo_dropped")
            text = stripped
            if not text:
                return []
        if not safety_here and not self.exempt:
            if _FILLER_LINE.match(text):
                # Never its own utterance: it rides with the next sentence or goes.
                self._filler = f"{self._filler} {text}".strip()
                return []
            if _VAGUE_PROMISE.search(text):
                self._count("vague_promise_dropped")
                self._skip_sentence = not (text.rstrip()[-1:] in ".!?")
                return []
            if _ANYTHING_ELSE.search(text) and (self.anything_else_asked or self.own_questions_open):
                self._count("anything_else_repeat_dropped" if self.anything_else_asked else "anything_else_early_dropped")
                return []
            if self.no_recap and self._is_recap(text):
                self._count("recap_dropped")
                self._skip_sentence = text.rstrip()[-1:] not in ".!?"
                return []
            if self._filler:
                filler, self._filler = self._filler, ""
                text = f"{filler} {text}"
        if not self._emitted and self.ledger is not None and not safety_here and self.ledger.repeats_last_reply(text):
            self._count("repeat_dropped")
            return []
        if not self._emitted and self.ledger is not None and not safety_here:
            ack, rest = self.ledger.opening_ack(text)
            if ack and ack in self.ledger.acks:
                # Already said this call: say the rest without it.
                self._count("ack_repeat_dropped")
                text = _tidy(rest)
                if not text:
                    return []
            elif ack:
                self.ledger.acks.append(ack)
            self.ledger.note_opening(rest if ack else text)
        n = word_count(text)
        is_question = text.rstrip().endswith("?")
        is_sentence_end = text.rstrip()[-1:] in ".!?"
        # Gate (Dec 2): the safety line or the disclosure is exempt from the breath budget, but only to the end
        # of that sentence: a whole exempt turn ran to 49 words (19 s) after the gas instruction.
        exempt = self.exempt or is_safety_line(text) or is_disclosure(text)
        self.exempt = exempt if not is_sentence_end else self._base_exempt
        if safety_here:
            self._skip_sentence = False
            return self._emit_sentence(text, is_question, is_sentence_end)
        if self.last_caller and _is_echo(text, self.last_caller):
            self._count("echo_dropped")
            return []
        if self._skip_sentence:
            # The rest of a sentence whose start was blocked: not said either.
            self._skip_sentence = not is_sentence_end
            self._count("rest_of_blocked_sentence_dropped")
            return []
        has_address = bool(streets_in(text)) or bool(_ADDRESS_LOOSE.search(raw))
        if has_address and self._address_said and not is_question:
            # Voice v5: an address is said at most once a reply (real call 5 read it back twice, two ways).
            self._count("address_repeat_dropped")
            self._skip_sentence = not is_sentence_end
            return []
        if has_address:
            self._address_said = True
        rule = self.facts.violation(raw) if self.facts is not None else None
        if not rule and _SELF_PREFERENCE.search(text):
            # Otto never picks a time for the caller ("eight works best for me").
            rule = "self_preference_dropped"
        if rule:
            # Never a price, time or coverage a tool didn't return on this call.
            self._count(rule)
            self.dropped.append((rule, text))
            if rule in ("fact_availability", "fact_time", "fact_day", "fact_commitment", "fact_price", "fact_coverage"):
                self._claim_dropped = True
            self._skip_sentence = not is_sentence_end
            return []
        if is_question and self.filled_goals and question_goal(text) in self.filled_goals:
            # Voice v8 (fix 2): never a question for a slot already filled ("which town?" after
            # "100 Main Street, Lakeview Springs"): the question goes, the session asks the next goal.
            self._count("filled_slot_question_dropped")
            self.dropped.append(("filled_slot_question_dropped", text))
            return []
        if _CALLBACK.search(text) and self.callback_said and (self.closing or not exempt):
            # Voice v8 (fix 5c): the owner call-back line is said once a call.
            self._count("callback_repeat_dropped")
            return []
        if self._post_tool and _HOLD_PHRASE.match(text):
            # The lookup is done: "one sec" now would promise a second wait.
            self._count("hold_after_result_dropped")
            return []
        if self.closing:
            if not _BYE.search(text) and self._words + n > CLOSING_WORD_CAP:
                # Gate (Dec 2): a recap ran to 39 words. The recap is capped near 12 s; the bye still goes.
                self._count("closing_over_cap_dropped")
                self._skip_sentence = not is_sentence_end
                return []
            if is_question:
                self._count("closing_question_dropped")  # a goodbye asks nothing
                return []
            if _BYE.search(text):
                # The bye goes last, with the callback promise if that's missing.
                self._held_bye = f"{self._held_bye} {text}".strip() if self._held_bye else text
                return []
        if exempt:
            return self._emit_sentence(text, is_question, is_sentence_end)
        if force_cut:
            self._count("hard_cut")
            self._over_cap = True
            return self._emit(truncate_words(text, max(8, self._turn_hard - self._words)))
        if is_question:
            if self._over_cap:
                # Past the budget: the middle went, the question (the move) stays.
                self._count("question_kept_past_cap")
            return self._emit_sentence(text, True, True)
        if self._over_cap or self._sentences >= self._turn_sentences or self._words + n > self._turn_hard:
            # Out of breath: drop it whole (never cut mid-thought), keep listening for the question.
            self._over_cap = True
            self._count("extra_sentence_dropped")
            return []
        out = self._emit_sentence(text, False, is_sentence_end)
        if self._words >= self._turn_soft:
            self._over_cap = True
        return out

    def _emit_sentence(self, text: str, is_question: bool, is_sentence_end: bool) -> list[str]:
        out = self._emit(text)
        if is_sentence_end:
            self._sentences += 1
        if is_question and not self.closing:
            # The question ends the turn: nothing after it is said.
            self._asked = True
            self._done = True
        return out

    def _emit(self, text: str, hold: bool = True) -> list[str]:
        if self._short:
            # Voice v8 (fix 5a): a short line held a moment rides with this one: one utterance.
            text = f"{self._short} {text}"
            self._short = ""
        if hold and word_count(text) < MIN_UTTERANCE_WORDS and not self._done and not is_backchannel(text) and not text.rstrip().endswith("?"):
            self._short = text
            self._words += word_count(text)
            self._emitted.append(text)
            if _CALLBACK.search(text):
                self.callback_said = True
            return []
        self._words += word_count(text)
        self._emitted.append(text)
        if _CALLBACK.search(text):
            self.callback_said = True
        return [text]


def shape_reply(
    text: str,
    *,
    prev_question: bool = False,
    exempt: bool = False,
    ack_played: bool = False,
    long_ok: bool = False,
    closing: bool = False,
    pending_question: str | None = None,
) -> str:
    """The whole reply through the shaper at once (tests, fixed lines)."""
    shaper = TurnShaper(prev_turn_ended_with_question=prev_question)
    shaper.start_turn(exempt=exempt, ack_played=ack_played, long_ok=long_ok, closing=closing)
    parts = shaper.feed(text + " ")
    parts += shaper.finish()
    return " ".join(parts)
