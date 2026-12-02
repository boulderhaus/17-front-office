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

# Per-scenario line conditions: steady background noise, or the bot's own audio
# coming back down the line (delayed, attenuated) as a phone with poor echo
# cancelling would send it.
OPTIONS = {
    "noise": {"noise_db": -32.0},
    "echo": {"echo_db": -24.0, "echo_delay_ms": 80},
    "echo35": {"echo_db": -35.0, "echo_delay_ms": 80},
}

# Lines that should cut the bot off; anything else that does is a false cut.
CUT_LINES = {"cutin"}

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
}


def all_lines() -> dict[str, str]:
    return dict(LINES)
