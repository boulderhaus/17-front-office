"""T4: the first piece of a reply is flushed at once; the rest within a flush budget; only the
end-of-reply Flushed closes the reply; a refused flush is not waited for."""

import json

from bot import deepgram_tts
from bot.deepgram_tts import FLUSH_BUDGET, FlushingDeepgramTTSService

import pytest


@pytest.fixture(autouse=True)
def _fresh_process_memory():
    deepgram_tts._LAST_REFUSED = 0.0
    yield
    deepgram_tts._LAST_REFUSED = 0.0


class FakeWS:
    state = None

    def __init__(self):
        self.sent = []

    async def send(self, msg):
        self.sent.append(json.loads(msg))


def tts_with_ws():
    tts = FlushingDeepgramTTSService(api_key="x", sample_rate=16000)
    ws = FakeWS()
    tts._websocket = ws
    tts._get_websocket = lambda: ws
    closed = []

    async def remove(ctx_id):
        closed.append(ctx_id)

    async def append(ctx_id, frame):
        pass

    tts.remove_audio_context = remove
    tts.append_to_audio_context = append
    tts.get_active_audio_context_id = lambda: "ctx"
    return tts, ws, closed


async def speak(tts, text):
    async for _ in tts.run_tts(text, "ctx"):
        pass


async def test_pieces_are_flushed_early_and_only_the_last_ack_ends_the_reply():
    tts, ws, closed = tts_with_ws()
    await speak(tts, "A slow drip in the kitchen,")
    await speak(tts, "that'll nag at you.")
    assert [m["type"] for m in ws.sent] == ["Speak", "Flush", "Speak", "Flush"]
    for _ in range(2):
        await tts.handle_message(json.dumps({"type": "Flushed"}))
    assert closed == []
    await tts.handle_message(json.dumps({"type": "Flushed"}))  # the end-of-reply flush
    assert closed == ["ctx"]


async def test_the_flush_budget_holds_and_a_refused_flush_is_not_waited_for():
    tts, ws, closed = tts_with_ws()
    for i in range(FLUSH_BUDGET + 5):
        await speak(tts, f"piece {i}.")
    flushes = sum(m["type"] == "Flush" for m in ws.sent)
    assert flushes <= FLUSH_BUDGET
    # Deepgram refuses one: that ack never comes, and early flushes rest.
    tts2, ws2, closed2 = tts_with_ws()
    await speak(tts2, "One sec.")
    await tts2.handle_message(json.dumps({"type": "Warning", "warn_msg": "Rate limit exceeded for flushes. Please try again later."}))
    assert tts2._extra_flushes == 0 and not tts2.may_flush_early(True)
    await tts2.handle_message(json.dumps({"type": "Flushed"}))
    assert closed2 == ["ctx"]


async def test_a_refused_end_of_reply_flush_is_sent_again_and_early_flushes_stay_off(monkeypatch):
    """Voice v5: real call 5 hit "Rate limit exceeded for flushes". The reply's text is
    still at Deepgram, so the end flush is asked for again; the call keeps going on
    end-of-reply flushes only."""
    import asyncio

    monkeypatch.setattr(deepgram_tts, "END_FLUSH_RETRY_S", (0.01,))
    tts, ws, closed = tts_with_ws()
    tts._websocket = ws
    await speak(tts, "Okay, got it.")  # early flush
    await tts.flush_audio("ctx")  # end of reply
    assert [m["type"] for m in ws.sent] == ["Speak", "Flush", "Flush"]
    await tts.handle_message(json.dumps({"type": "Flushed"}))  # the early one
    await tts.handle_message(json.dumps({"type": "Warning", "warn_msg": "Rate limit exceeded for flushes. Please try again later."}))
    assert closed == []
    await asyncio.sleep(0.05)
    assert [m["type"] for m in ws.sent][-1] == "Flush" and len(ws.sent) == 4  # sent again
    await tts.handle_message(json.dumps({"type": "Flushed"}))
    assert closed == ["ctx"]
    # Early flushes stay off for the rest of the call, well past the old one-minute rest.
    assert not tts.may_flush_early(True, now=10_000.0)
    await speak(tts, "Next reply.")
    assert [m["type"] for m in ws.sent][-1] == "Speak"


async def test_a_refusal_is_remembered_by_the_next_call_for_ten_minutes():
    """Voice v6 (G8): the next call sends each reply as one flush from the start."""
    tts, ws, _ = tts_with_ws()
    await speak(tts, "One sec.")
    await tts.handle_message(json.dumps({"type": "Warning", "warn_msg": "Rate limit exceeded for flushes. Please try again later."}))
    next_call, ws2, _ = tts_with_ws()
    assert not next_call.may_flush_early(True)
    await speak(next_call, "Hi there.")
    assert [m["type"] for m in ws2.sent] == ["Speak"]
    import time

    assert next_call.may_flush_early(True, now=time.monotonic() + deepgram_tts.REFUSED_MEMORY_S + 1)
