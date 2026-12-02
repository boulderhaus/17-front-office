"""Voice v6 (real call 6): greeting at once, the server's own lookups, fitted openers,
one reply per utterance, the expects label, the lab recording and the flush memory."""

import array
import asyncio
import base64
import json
import time
from pathlib import Path

import httpx
from pipecat.frames.frames import OutputAudioRawFrame, TTSSpeakFrame

from bot.acks import OPENER_LINES, HOLD_CLASSES, AckLibrary
from bot.config import Settings
from bot.greeting import EarlyGreeting, GreetingCache, PumpedWebSocket, media_messages
from bot.metrics import CallMetrics
from bot.otto_api import CallStart, UtteranceAnswer
from bot.pipeline import CallSession, lab_record_for
from bot.processors import VoiceOut
from bot.style import TurnShaper
from bot.telnyx_call import CallControl


def tone(ms: int = 300, amp: int = 3000) -> bytes:
    return array.array("h", [amp if i % 8 < 4 else -amp for i in range(8 * ms)]).tobytes()


class FakeLLM:
    def __init__(self):
        self.pushed = []

    async def push_frame(self, frame, direction=None):
        self.pushed.append(frame)


def session(tmp_path: Path, **settings) -> CallSession:
    s = CallSession(settings=Settings(**settings), api=None, control=None, call_id="v6:c", from_number="unknown", to_number="+15550100222")  # type: ignore[arg-type]
    s.llm = FakeLLM()
    s.start = CallStart.from_json({"owner_name": "Dale"})
    s._utterances.put_nowait = lambda item: None
    lib = AckLibrary(voice_key="test", renderer=None, cache_dir=tmp_path)
    lib.clips = {line: tone() for line in OPENER_LINES + [l for v in HOLD_CLASSES.values() for l in v]}
    s.acks, s.openers_on = lib, True
    return s


class Ctx:
    def __init__(self, msgs):
        self.msgs = msgs

    def get_messages(self):
        return list(self.msgs)

    def set_messages(self, m):
        self.msgs = m


# -- G1: the greeting ----------------------------------------------------------------------


async def test_greeting_cache_renders_once_and_picks_a_wording_for_the_number(tmp_path):
    rendered = []

    async def render(text):
        rendered.append(text)
        return tone(400)

    async def fetch():
        return [{"to": "+15550100222", "variants": ["Hi, this is Otto.", "Maple Leaf, Otto here."]}]

    cache = GreetingCache(tmp_path)
    assert cache.pick("v", "+15550100222") is None
    assert await cache.warm(fetch, "v", render) == 2
    text, pcm = cache.pick("v", "+15550100222")
    assert text in ("Hi, this is Otto.", "Maple Leaf, Otto here.") and pcm
    # From disk in a new process, no render again.
    again = GreetingCache(tmp_path)
    again.remember("+15550100222", ["Hi, this is Otto."])
    await again.render("v", render, ["Hi, this is Otto."])
    assert rendered.count("Hi, this is Otto.") == 1 and again.pick("v", "+15550100222")


class FakeWS:
    def __init__(self, incoming=()):
        self.sent = []
        self.incoming = asyncio.Queue()
        for m in incoming:
            self.incoming.put_nowait(m)

    async def send_text(self, data):
        self.sent.append(json.loads(data))

    async def receive(self):
        return await self.incoming.get()


async def test_a_cached_greeting_is_written_within_moments_of_stream_start():
    ws = FakeWS()
    stream_started = time.monotonic()
    g = EarlyGreeting(ws.send_text, stream_started)
    started = []
    g.on_started = started.append
    await g.play("Hi, this is Otto.", tone(1000), "cached")
    assert g.first_audio_ms is not None and g.first_audio_ms < 300
    assert len(ws.sent) == 50 and all(m["event"] == "media" for m in ws.sent)  # 1 s in 20 ms frames
    assert started and g.duration_s == 1.0


async def test_caller_talking_over_the_greeting_stops_it_and_early_audio_reaches_the_pipeline():
    from pipecat.audio import g711

    loud = json.dumps({"event": "media", "media": {"payload": base64.b64encode(g711.pcm_to_ulaw(tone(20, 12000))).decode()}})
    ws = FakeWS([{"type": "websocket.receive", "text": loud} for _ in range(20)])
    g = EarlyGreeting(ws.send_text, time.monotonic())
    stopped = []
    g.on_stopped = stopped.append
    await g.play("Hi, this is Otto.", tone(3000), "cached")
    pumped = PumpedWebSocket(ws, g)
    pumped.start()
    got = [await asyncio.wait_for(pumped.receive(), 1) for _ in range(20)]
    assert len(got) == 20  # nothing the caller said early is lost
    assert g.cut and stopped and ws.sent[-1] == {"event": "clear"}
    # Never restarted.
    await g.play("Hi, this is Otto.", tone(1000), "cached")
    assert ws.sent[-1] == {"event": "clear"}
    pumped.stop()


async def test_once_the_pipeline_listens_the_early_watch_stops(tmp_path):
    from pipecat.audio import g711

    loud = json.dumps({"event": "media", "media": {"payload": base64.b64encode(g711.pcm_to_ulaw(tone(20, 12000))).decode()}})
    ws = FakeWS([{"type": "websocket.receive", "text": loud} for _ in range(20)])
    g = EarlyGreeting(ws.send_text, time.monotonic())
    await g.play("Hi.", tone(3000), "cached")
    pumped = PumpedWebSocket(ws, g)
    pumped.pipeline_listening = True
    pumped.start()
    for _ in range(20):
        await asyncio.wait_for(pumped.receive(), 1)
    assert not g.cut  # the pipeline's own barge-in decides from here
    pumped.stop()


def test_media_frames_are_20_ms():
    assert len(media_messages(tone(100))) == 5


# -- G2: the server's own lookups ------------------------------------------------------------


AREA = {"status": "covered", "say": "Yep, we go out that way.", "say_variants": ["Yep, we go out that way."], "goal": {"id": "callback", "about": "x", "expects": "yes_no"}, "open_goals": ["callback"], "known": {"coverage": "covered"}}


async def test_server_lookups_are_spoken_at_once_and_sit_in_the_models_context(tmp_path):
    s = session(tmp_path)
    s.state.last_user_text = "It's 42 Birch Lane in Lakeview."
    await s.act_on(UtteranceAnswer(lookups=[{"tool": "check_service_area", "arguments": {"address": "42 Birch Lane in Lakeview"}, "result": dict(AREA)}]))
    spoken = [f.text for f in s.llm.pushed if isinstance(f, TTSSpeakFrame)]
    assert spoken == ["Yep, we go out that way."]
    ctx = Ctx([{"role": "assistant", "content": "Hi, how can I help?"}, {"role": "user", "content": "It's 42 Birch Lane in Lakeview."}])
    s.shape(ctx)
    roles = [(m.get("role"), bool(m.get("tool_calls"))) for m in ctx.msgs if m.get("role") != "system"]
    assert roles[1:4] == [("user", False), ("assistant", True), ("tool", False)]
    tool = next(m for m in ctx.msgs if m.get("role") == "tool")
    assert json.loads(tool["content"])["already_said"] == "Yep, we go out that way."
    # The model asking again gets the office's answer: no second lookup, no second say line.
    assert s.office_result("check_service_area", {"address": "42 birch lane in lakeview"})["status"] == "covered"
    await s.act_on(UtteranceAnswer(lookups=[{"tool": "check_service_area", "arguments": {}, "result": dict(AREA)}]))
    assert [f.text for f in s.llm.pushed if isinstance(f, TTSSpeakFrame)] == ["Yep, we go out that way."]


async def test_a_request_for_an_address_line_waits_for_the_servers_answer(tmp_path):
    s = session(tmp_path, lookup_wait_s=1.0)
    s.state.turn_expects = "address"
    ctx = Ctx([{"role": "user", "content": "It's 42 Birch Lane."}])

    async def answer_soon():
        await asyncio.sleep(0.05)
        s.state.last_user_text = "It's 42 Birch Lane."
        await s.act_on(UtteranceAnswer(lookups=[{"tool": "check_service_area", "arguments": {"address": "42 Birch Lane"}, "result": dict(AREA)}]))
        s._answered.add("it's 42 birch lane")
        s._answer_waits.pop("it's 42 birch lane").set_result(True)

    t0 = time.monotonic()
    await asyncio.gather(s.prepare(ctx), answer_soon())
    assert 0.04 <= time.monotonic() - t0 < 0.5
    assert any(m.get("role") == "tool" for m in ctx.msgs)
    # Not an address: no wait at all.
    s2 = session(tmp_path, lookup_wait_s=1.0)
    t1 = time.monotonic()
    await s2.prepare(Ctx([{"role": "user", "content": "Tomorrow morning works."}]))
    assert time.monotonic() - t1 < 0.05


async def test_the_wait_has_a_ceiling(tmp_path):
    s = session(tmp_path, lookup_wait_s=0.05)
    s.state.turn_expects = "address"
    t0 = time.monotonic()
    await s.prepare(Ctx([{"role": "user", "content": "It's 42 Birch Lane."}]))
    # v8: an unposted line gets the budget plus the post's own hold (0.8 s), never more.
    assert time.monotonic() - t0 < 1.0


# -- G3: openers -------------------------------------------------------------------------------


async def test_a_still_with_you_clip_when_the_reply_is_slow_after_the_opener(tmp_path):
    s = session(tmp_path)
    m = CallMetrics()
    m.turn_ended(time.monotonic())
    vo = VoiceOut(s.state, s.acks, m)
    pushed = []

    async def push(frame, direction=None):
        pushed.append(frame)

    vo.push_frame = push
    vo.opener_source = s.take_opener
    vo.still_after_s = 0.01
    s.state.last_user_text = "the faucet drips"
    s.plan_opener("the faucet drips")
    await vo._opener_after(0.0)
    clips = [f for f in pushed if isinstance(f, OutputAudioRawFrame)]
    assert len(clips) == 2  # the opener, then one still-with-you clip


def test_the_opener_note_says_it_was_only_a_small_reaction(tmp_path):
    from bot.pipeline import opener_note

    note = opener_note("Oh.")
    assert "just a small reaction" in note and "answer them or ask" in note


# -- G4: one reply, one utterance ------------------------------------------------------------------


def shaped(text: str, **flags) -> tuple[list[str], dict]:
    sh = TurnShaper()
    sh.start_turn()
    for k, v in flags.items():
        setattr(sh, k, v)
    out = sh.feed(text + " ") + sh.finish()
    return out, sh.rules


def test_filler_lines_never_go_out_alone():
    out, rules = shaped("No problem. One last thing. Do you have pets?")
    assert out == ["No problem. One last thing. Do you have pets?"]
    out, rules = shaped("Great.")
    assert out == [] and rules.get("filler_only_dropped")


def test_vague_promises_go():
    out, rules = shaped("Let me have the owner follow up on that on the callback. Anything else?")
    assert "follow" not in " ".join(out) and rules.get("vague_promise_dropped")


def test_anything_else_is_asked_once_and_after_the_shops_questions():
    out, rules = shaped("Okay, I'll pass that on. Anything else?", own_questions_open=True)
    assert "Anything else" not in " ".join(out) and rules.get("anything_else_early_dropped")
    out, rules = shaped("Anything else, Sam?", anything_else_asked=True)
    assert out == [] and rules.get("anything_else_repeat_dropped")


def test_no_recap_when_nothing_was_booked():
    snippets = ("slow kitchen faucet drip", "One small dog.")
    out, rules = shaped(
        "So a slow kitchen faucet drip, one small dog. The owner will call you back to set a time since nothing's open.",
        no_recap=True, known_snippets=snippets,
    )
    assert out == ["The owner will call you back to set a time since nothing's open."] and rules.get("recap_dropped")


# -- G5, G6, G7 -----------------------------------------------------------------------------------


def test_flux_eager_threshold_has_a_short_env_name(monkeypatch):
    monkeypatch.setenv("FLUX_EAGER_THRESHOLD", "0.3")
    assert Settings.from_env().flux_eager_eot_threshold == 0.3
    monkeypatch.delenv("FLUX_EAGER_THRESHOLD")
    assert Settings.from_env().flux_eager_eot_threshold == 0.4


async def test_lab_recording_only_for_a_listed_shop_and_dual_channel():
    on = Settings(lab_record=True, lab_record_tenant_ids=("tenant_lab",), telnyx_api_key="x")
    assert lab_record_for(on, "tenant_lab") and not lab_record_for(on, "tenant_other")
    assert not lab_record_for(Settings(lab_record_tenant_ids=("tenant_lab",)), "tenant_lab")
    seen = []

    def handler(request):
        seen.append(json.loads(request.content))
        return httpx.Response(200, json={"data": {"result": "ok"}})

    rid = await CallControl(on, transport=httpx.MockTransport(handler)).record_start("v6:c")
    assert seen[0]["channels"] == "dual" and rid and rid.startswith("otto-lab-")


async def test_a_withdrawn_question_never_moves_what_the_caller_is_answering(tmp_path):
    s = session(tmp_path)
    s.state.turn_expects = "free"
    await s.on_asked("name")  # the withdrawn reply asked for a name
    s.state.eager_release_text = "my faucet drips"
    await s.on_withdraw()
    assert s.state.expects == "free" and not s._asked_expects


async def test_the_turn_label_is_what_the_caller_was_answering():
    from pipecat.frames.frames import UserStoppedSpeakingFrame
    from pipecat.processors.frame_processor import FrameDirection

    from bot.state import CallState

    st = CallState()
    m = CallMetrics()
    vo = VoiceOut(st, None, m)

    async def push(frame, direction=None):
        pass

    vo.push_frame = push
    # The agent asked for a name; the server's answer already moved expects on to the next goal.
    st.turn_expects, st.expects = "name", "yes_no"
    await VoiceOut.process_frame(vo, UserStoppedSpeakingFrame(), FrameDirection.DOWNSTREAM)
    assert m.current.expects == "name"
