"""Call-start warm-ups, the recognizer's keyterms and the boot network log (bot/warmup.py)."""

import asyncio
import json

from bot.warmup import WARM_TEXT, keyterms, warm_cartesia

PROMPT = "You are Otto, answering the phone at North Star Heating, a small plumbing shop. Area served: Springfield IL, 62701, Lakeview IL. Today is"


def test_keyterms_shop_owner_towns_trade():
    terms = keyterms("North Star Heating", "Dale", PROMPT)
    assert terms[:4] == ["North Star Heating", "Dale", "Springfield", "Lakeview"]
    assert "62701" not in terms and "faucet" in terms
    assert keyterms("", None, "no facts here") == []


class FakeWs:
    def __init__(self):
        self.sent = []

    async def send(self, msg):
        self.sent.append(json.loads(msg))


class FakeCartesia:
    def __init__(self, ws):
        self._websocket = ws

    def _get_websocket(self):
        return self._websocket

    def _build_msg(self, text="", continue_transcript=True, add_timestamps=True, context_id=""):
        return json.dumps({"transcript": text, "continue": continue_transcript, "context_id": context_id})


def test_warm_cartesia_sends_one_throwaway_context():
    ws = FakeWs()
    assert asyncio.run(warm_cartesia(FakeCartesia(ws)))
    assert len(ws.sent) == 1
    assert ws.sent[0]["transcript"] == WARM_TEXT and ws.sent[0]["continue"] is False
    assert ws.sent[0]["context_id"].startswith("warmup-")


def test_warm_cartesia_skips_other_voices():
    assert not asyncio.run(warm_cartesia(object()))
