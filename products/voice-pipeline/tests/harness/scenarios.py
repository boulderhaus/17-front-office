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

LINES = {
    "leak": "Hi, yeah, my kitchen sink is leaking under the cabinet.",
    "tomorrow": "Can somebody come out and look at it tomorrow?",
    "morning": "The morning works. My name is Dana.",
    "mhm": "Mhm.",
    "heater": "Yeah, my water heater is banging really loud and there's water all over the floor around it.",
    "cutin": "Wait, sorry, it's actually the one in the upstairs closet.",
    "thanks": "Okay, thanks.",
}


def all_lines() -> dict[str, str]:
    return dict(LINES)
