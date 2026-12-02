"""Synthetic caller scripts. Invented details only."""

CALLER_VOICE = "Inworld.TTS2.Alex"

# A step: (line key, when to say it)
#   "after_bot"            once the bot has finished speaking and been quiet a moment
#   ("into_bot", seconds)  while the bot talks, that many seconds into its audio this turn
SCENARIOS = {
    "routine": [
        ("leak", "after_bot"),
        ("tomorrow", "after_bot"),
        ("morning", "after_bot"),
    ],
    "interrupt": [
        ("mhm", ("into_bot", 0.9)),
        ("heater", "after_bot"),
        ("cutin", ("into_bot", 0.5)),
        ("thanks", "after_bot"),
    ],
}

SCENARIOS["noise"] = list(SCENARIOS["routine"])
SCENARIOS["cough"] = [
    ("cough", ("into_bot", 0.8)),
    ("leak", "after_bot"),
    ("cough", ("into_bot", 0.6)),
    ("tomorrow", "after_bot"),
]
SCENARIOS["echo"] = list(SCENARIOS["interrupt"])

# "@voice:<mode>" steps call the service's /debug/voice instead of speaking.
SCENARIOS["voicebreak"] = [
    ("leak", "after_bot"),
    ("@voice:break", ("into_bot", 0.3)),
    ("tomorrow", "after_bot"),
    ("morning", "after_bot"),
]
SCENARIOS["voicedead"] = [
    ("leak", "after_bot"),
    ("@voice:break_all", ("into_bot", 0.3)),
    ("tomorrow", "after_bot"),
]
SCENARIOS["echo35"] = list(SCENARIOS["interrupt"])
# The server ends the call; the caller says "bye" over the goodbye, which must not cut it.
SCENARIOS["goodbye"] = [
    ("leak", "after_bot"),
    ("tomorrow", "after_bot"),
    ("morning", "after_bot"),
    ("thatsit", "after_bot"),
    ("bye", ("into_bot", 1.0)),
]

# Lookup turns: an address (service-area check), then a time request (availability).
SCENARIOS["lookup"] = [
    ("leak", "after_bot"),
    ("address", "after_bot"),
    ("tomorrow", "after_bot"),
    ("morning", "after_bot"),
    ("thatsit", "after_bot"),
]

# Voice v3 calls: "@answer" steps pick the caller's line from what Otto just asked
# (ANSWERS, by the first pattern that matches Otto's last line), so the order of
# questions is Otto's own, as on a real call. A line key with "+" joins clips with
# a pause between them (a caller thinking mid-answer).
_ROUTINE_ANSWERS = [
    (r"\b(pets?|dogs?|animals?)\b", "pets"),
    (r"\b(address|street|where(?:'s| is| are|abouts)|what city)\b", "address"),
    (r"\b(number|reach you)\b", "number_ok"),
    (r"\b(name|who am i|speaking with|who's this|who is this)\b", "name"),
    (r"\b(which|either|or|better|works for you|day is best|what day|day works)\b", "pick_first"),
    (r"\b(anything else|all set|that it)\b", "thatsit"),
]
ANSWERS = {
    "drip": _ROUTINE_ANSWERS,
    "notimes": [(p, "day_pref" if k == "pick_first" else k) for p, k in _ROUTINE_ANSWERS],
    "gas": [
        (r"\b(outside|out of the house|leave|911)\b", "outside"),
        (r"\b(address|street|where(?:'s| is| are|abouts))\b", "address"),
        (r"\b(number|reach you)\b", "number_ok"),
        (r"\b(name|who am i|speaking with|who's this)\b", "name"),
        (r"\b(anything else)\b", "thatsit"),
    ],
    "slow": [
        (r"\b(address|street|where(?:'s| is| are|abouts)|what city)\b", "address_slow"),
        (r"\b(number|reach you)\b", "number_slow"),
        (r"\b(name|who am i|speaking with|who's this)\b", "name"),
        (r"\b(pets?|dogs?)\b", "pets"),
        (r"\b(which|or|better|works for you|day is best|what day)\b", "pick_first"),
        (r"\b(anything else|all set)\b", "thatsit"),
    ],
}
FALLBACK_ANSWER = "okay"
ANSWERS["slowname"] = [(p, "name_slow" if k == "name" else k) for p, k in ANSWERS["slow"]]
SCENARIOS["drip"] = [("drip", "after_bot")] + [("@answer", "after_bot")] * 12
SCENARIOS["notimes"] = [("drip", "after_bot")] + [("@answer", "after_bot")] * 12
SCENARIOS["gas"] = [("gas", "after_bot")] + [("@answer", "after_bot")] * 9
SCENARIOS["slow"] = [("drip_slow", "after_bot")] + [("@answer", "after_bot")] * 9
# A name with a pause in it ("My name is John... Smith") and the slow address.
SCENARIOS["slowname"] = [("drip", "after_bot")] + [("@answer", "after_bot")] * 9
# Pre-deploy gate scenarios (tools/gate.py), on the real server. Made-up callers only.
# Name, town, problem and call-back number all volunteered in the first line, out of order.
SCENARIOS["volunteer"] = [("volunteer", "after_bot")] + [("@answer", "after_bot")] * 12
ANSWERS["volunteer"] = _ROUTINE_ANSWERS
# Two real interruptions mid-sentence (each changes the facts).
SCENARIOS["interrupt2"] = [("drip", "after_bot"), ("@answer", "after_bot"), ("cut_a", ("into_bot", 0.8)), ("@answer", "after_bot"), ("cut_b", ("into_bot", 0.8))] + [("@answer", "after_bot")] * 11
ANSWERS["interrupt2"] = _ROUTINE_ANSWERS
# Six seconds of silence mid-call, then the answer.
SCENARIOS["silence"] = [("drip", "after_bot"), ("@answer", "after_bot"), ("@pause:6", "after_bot"), ("@answer", "now")] + [("@answer", "after_bot")] * 11
ANSWERS["silence"] = _ROUTINE_ANSWERS
# "Hi" said over the greeting.
SCENARIOS["hi_over"] = [("hi", ("into_bot", 0.6)), ("drip", "after_bot")] + [("@answer", "after_bot")] * 12
ANSWERS["hi_over"] = _ROUTINE_ANSWERS
# A sincere "are you a real person?" mid-call.
SCENARIOS["realperson"] = [("drip", "after_bot"), ("@answer", "after_bot"), ("realperson", "after_bot")] + [("@answer", "after_bot")] * 12
ANSWERS["realperson"] = _ROUTINE_ANSWERS
# The calendar lookup never answers in time (the gate's server sleeps past the budget).
SCENARIOS["slowcal"] = list(SCENARIOS["notimes"])
ANSWERS["slowcal"] = ANSWERS["notimes"]

# The fake server's calendar per scenario (POST /debug/fake-otto/reset).
FAKE_SETUP = {"notimes": {"availability": "none"}, "slowcal": {"availability": "timeout"}}

# Per-scenario line conditions: steady background noise, or the bot's own audio
# coming back down the line (delayed, attenuated) as a phone with poor echo
# cancelling would send it.
OPTIONS = {
    "noise": {"noise_db": -32.0},
    "echo": {"echo_db": -24.0, "echo_delay_ms": 80},
    "echo35": {"echo_db": -35.0, "echo_delay_ms": 80},
}

# Lines that should cut the bot off; anything else that does is a false cut.
CUT_LINES = {"cutin", "cut_a", "cut_b"}

LINES = {
    "leak": "Hi, yeah, my kitchen sink is leaking under the cabinet.",
    "tomorrow": "Can somebody come out and look at it tomorrow?",
    "morning": "The morning works. My name is Dana.",
    "mhm": "Mhm.",
    "heater": "Yeah, my water heater is banging really loud and there's water all over the floor around it.",
    "cutin": "Wait, sorry, it's actually the one in the upstairs closet.",
    "thanks": "Okay, thanks.",
    "thatsit": "Nope, that's it.",
    "bye": "Okay, bye.",
    "address": "It's 42 Birch Lane in Lakeview.",
    "drip": "Hi, yeah, my kitchen faucet has a slow drip. It's not urgent or anything.",
    "drip_slow": "Hi, um, my kitchen faucet, it's got this slow drip,+and it's not urgent.",
    "name": "It's Sam Carter.",
    "number_ok": "Yeah, this number's good.",
    "number_slow": "Yeah,+this one's fine.",
    "address_slow": "It's forty two,+Birch Lane, in Lakeview.",
    "pets": "Just one small dog.",
    "pick_first": "The first one works.",
    "day_pref": "Thursday morning would be great.",
    "gas": "Hi, um, I think I smell gas in my kitchen. It's pretty strong.",
    "outside": "Okay, we're outside now.",
    "okay": "Okay.",
    "name_slow": "My name is John,+Smith.",
    "volunteer": "Hi, this is Jordan Ellis, I'm over in Lakeview, 42 Birch Lane, and my kitchen faucet keeps dripping. This number's the best one to call back.",
    "cut_a": "Oh wait, sorry, it's actually the bathroom sink, not the kitchen.",
    "cut_b": "Sorry, one more thing, it's dripping a lot faster since this morning.",
    "hi": "Hi.",
    "realperson": "Wait, are you a real person?",
}


def all_lines() -> dict[str, str]:
    return dict(LINES)
