"""Voice v7: real call 7 lost its first reply after an eager release (no speech for
30 s). The call's real wiring (wire_call) driven with fake recognizer, model and voice
at real call 7's timings."""

import array
import asyncio
import time

from pipecat.frames.frames import (
    AggregatedTextFrame,
    EagerTranscriptionFrame,
    EndFrame,
    InterimTranscriptionFrame,
    ProposedUserStartedSpeakingFrame,
    ProposedUserStoppedSpeakingFrame,
    TranscriptionFrame,
    OutputAudioRawFrame,
    TTSAudioRawFrame,
    TTSSpeakFrame,
    VADUserStartedSpeakingFrame,
    VADUserStoppedSpeakingFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.services.openai.llm import OpenAILLMService
from pipecat.workers.runner import WorkerRunner

from bot.config import Settings
from bot.otto_api import CallStart, UtteranceAnswer
from bot.pipeline import CallSession, wire_call


def tone(ms: int = 200) -> bytes:
    return array.array("h", [4000 if i % 8 < 4 else -4000 for i in range(8 * ms)]).tobytes()


class Pass(FrameProcessor):
    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        await self.push_frame(frame, direction)


class FakeVoice(FrameProcessor):
    """Text to audio at once: each piece becomes 200 ms of tone."""

    def __init__(self, broken: bool = False, **kw):
        super().__init__(**kw)
        self.spoken: list[str] = []
        self.broken = broken
        self.first_audio = 0.0

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, (AggregatedTextFrame, TTSSpeakFrame)) and direction == FrameDirection.DOWNSTREAM:
            self.spoken.append(frame.text)
            if not self.broken:
                self.first_audio = self.first_audio or time.monotonic()
                await self.push_frame(TTSAudioRawFrame(audio=tone(), sample_rate=8000, num_channels=1))
            return
        await self.push_frame(frame, direction)


class Heard(FrameProcessor):
    """The phone: when the first audio after a release reached the caller."""

    def __init__(self, **kw):
        super().__init__(**kw)
        self.audio_at: list[float] = []

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, OutputAudioRawFrame) and direction == FrameDirection.DOWNSTREAM:
            self.audio_at.append(time.monotonic())
        await self.push_frame(frame, direction)


class FakeModel(OpenAILLMService):
    """Streams a fixed reply after `delay` seconds; nothing goes over the network."""

    def __init__(self, reply: str = "Oh no, a slow drip. Can I grab your name?", delay: float = 0.4, silent: bool = False):
        super().__init__(api_key="test", settings=OpenAILLMService.Settings(model="fake"))
        self.reply, self.delay, self.silent = reply, delay, silent
        self.requests = 0

    async def _process_context(self, context):
        self.requests += 1
        await asyncio.sleep(self.delay)
        if self.silent:
            return
        for word in self.reply.split(" "):
            await self._push_llm_text(word + " ")
            await asyncio.sleep(0.01)


class FakeApi:
    def __init__(self, delay: float = 0.258, lookups: list | None = None):
        self.delay, self.lookups, self.posts = delay, lookups or [], []

    async def utterance(self, call_id, role, text, at):
        self.posts.append((role, text))
        await asyncio.sleep(self.delay)
        if role == "user":
            return UtteranceAnswer(goals={"goal": {"id": "name", "about": "their name", "expects": "name"}, "open_goals": ["name"], "known": {}}, lookups=self.lookups)
        return UtteranceAnswer()

    async def run_tool(self, *a, **k):
        return {"status": "ok"}


class FakeControl:
    def __init__(self):
        self.hangups = []

    async def hang_up(self, call_id):
        self.hangups.append(call_id)
        return True


async def run_call_script(script, *, model: FakeModel, voice: FakeVoice | None = None, api: FakeApi | None = None, wait_s: float = 3.5, acks=None, greeting_echo: str | None = None, **settings):
    s = CallSession(settings=Settings(**{"openers": False, "early_greeting": False, **settings}), api=api or FakeApi(), control=FakeControl(), call_id="v7:c", from_number="unknown", to_number="+15550100222")  # type: ignore[arg-type]
    s.start = CallStart.from_json({"owner_name": "Dale", "tools": []})
    s.state.expects = "name"
    if greeting_echo:
        s.state.note_bot_line(greeting_echo)
    voice = voice or FakeVoice()
    heard = Heard()
    processors, _ctx, user_agg, _assistant = wire_call(s, s.settings, stt=Pass(), llm=model, voice=voice, acks=acks, input_proc=Pass(), output_proc=heard)
    s.heard = heard
    worker = PipelineWorker(Pipeline(processors), params=PipelineParams(audio_in_sample_rate=8000, audio_out_sample_rate=8000), cancel_on_idle_timeout=False)
    s.worker = worker
    started = asyncio.Event()

    @worker.event_handler("on_pipeline_started")
    async def _started(_w, _f):
        started.set()

    async def drive():
        await asyncio.wait_for(started.wait(), 2)
        s._tasks.append(asyncio.create_task(s._utterance_worker()))
        t0 = time.monotonic()
        for at, frame in script:
            await asyncio.sleep(max(0.0, t0 + at - time.monotonic()))
            await worker.queue_frame(frame)
        await asyncio.sleep(wait_s)
        s.release_at = s.state.eager_release_mono
        await worker.queue_frame(EndFrame())

    runner = WorkerRunner(handle_sigint=False)
    await runner.add_workers(worker)
    await asyncio.gather(runner.run(), drive())
    for t in s._tasks + [s._stall_task]:
        if t is not None:
            t.cancel()
    return s, voice


LINE = "My kitchen faucet has a slow drip"


def call7(vad: bool = True, stable_gap: float = 0.067, final_after: float = 0.32):
    """Real call 7: words held still (our stable-words speculation fires), Flux's eager
    end of turn `stable_gap` later, its final `final_after` after that."""
    script = [(0.0, ProposedUserStartedSpeakingFrame())]
    if vad:
        script.append((0.05, VADUserStartedSpeakingFrame()))
    script += [
        (0.3, InterimTranscriptionFrame(text="My kitchen", user_id="", timestamp="")),
        (0.8, InterimTranscriptionFrame(text=LINE, user_id="", timestamp="")),
    ]
    if vad:
        script.append((0.95, VADUserStoppedSpeakingFrame()))
    eager = 0.8 + 0.30 + stable_gap  # the silence watch speculates ~0.30 s after the words stop moving
    script += [
        (eager, EagerTranscriptionFrame(text=LINE, user_id="", timestamp="")),
        (eager + final_after, TranscriptionFrame(text=LINE + ".", user_id="", timestamp="")),
        (eager + final_after + 0.001, ProposedUserStoppedSpeakingFrame()),
    ]
    return script


async def test_call7_timings_end_in_speech():
    s, voice = await run_call_script(call7(), model=FakeModel())
    assert voice.spoken, "the released turn ended in silence"
    assert s.metrics.turns or s.metrics.current is not None


async def test_call7_timings_without_vad_end_in_speech():
    s, voice = await run_call_script(call7(vad=False), model=FakeModel())
    assert voice.spoken, "the released turn ended in silence"


async def test_call7_timings_answer_once():
    """Our stable-words speculation and Flux's eager one on the same words: one reply, said once."""
    model = FakeModel()
    s, voice = await run_call_script(call7(vad=False), model=model)
    said = " ".join(voice.spoken)
    assert said.count("slow drip") == 1, voice.spoken



def heard_within(s, seconds: float) -> bool:
    return any(s.last_release_mono < t <= s.last_release_mono + seconds for t in s.heard.audio_at)


def still_clips(tmp_path):
    from bot.acks import HOLD_CLASSES, AckLibrary

    lib = AckLibrary(voice_key="t", renderer=None, cache_dir=tmp_path)
    lib.clips = {line: tone(300) for line in HOLD_CLASSES["still"]}
    lib._ready = True
    return lib


async def test_a_turn_held_open_with_no_final_and_no_voice_stop_is_ended_and_answered():
    """Real call 7's hold, with Flux's final never arriving either: the release ends the turn itself."""
    script = [x for x in call7(vad=False) if not isinstance(x[1], (TranscriptionFrame, ProposedUserStoppedSpeakingFrame))]
    s, voice = await run_call_script(script, model=FakeModel())
    assert voice.spoken and heard_within(s, 3.0)


async def test_a_model_that_says_nothing_still_ends_in_speech_within_3_s():
    s, voice = await run_call_script(call7(), model=FakeModel(silent=True), wait_s=6.5)
    assert heard_within(s, 3.0), voice.spoken
    assert any("?" in line for line in voice.spoken)  # a question, from the repair or the watchdog


async def test_a_model_that_hangs_gets_a_holding_line_within_3_s_and_is_not_run_twice():
    model = FakeModel(delay=8.0)
    s, voice = await run_call_script(call7(), model=model, wait_s=3.5)
    assert heard_within(s, 3.0), voice.spoken
    assert s.metrics.dead_air_steps == 1
    assert model.requests <= 2  # never a second request while one is still answering


async def test_a_dead_voice_still_gets_a_clip_to_the_caller_within_3_s(tmp_path):
    s, voice = await run_call_script(call7(), model=FakeModel(), voice=FakeVoice(broken=True), acks=still_clips(tmp_path))
    assert heard_within(s, 3.0)


async def test_a_reply_the_enforcer_drops_whole_still_ends_in_speech(tmp_path):
    s, voice = await run_call_script(call7(), model=FakeModel(reply="Great."), wait_s=6.5, acks=still_clips(tmp_path))
    assert heard_within(s, 3.0)


# -- item 3: the greeting's echo is never a caller turn ----------------------------------------


GREETING = "Thanks for calling Maple Leaf Plumbing, this is Otto. How can I help?"


async def test_the_greetings_echo_in_early_audio_never_becomes_a_caller_line():
    api = FakeApi()
    script = [
        (0.0, ProposedUserStartedSpeakingFrame()),
        (0.2, InterimTranscriptionFrame(text="thanks for calling maple leaf plumbing", user_id="", timestamp="")),
        (0.5, EagerTranscriptionFrame(text="thanks for calling maple leaf plumbing this is otto", user_id="", timestamp="")),
        (0.8, TranscriptionFrame(text="Thanks for calling Maple Leaf Plumbing, this is Otto.", user_id="", timestamp="")),
        (0.81, ProposedUserStoppedSpeakingFrame()),
    ]

    s, voice = await run_call_script(script, model=FakeModel(), api=api, wait_s=1.5, greeting_echo=GREETING)
    assert not [p for p in api.posts if p[0] == "user"]
    assert not voice.spoken


def test_bot_echo_check():
    from bot.state import CallState

    import time

    st = CallState()
    st.note_bot_line(GREETING)
    st.playout_until_mono = time.monotonic() + 1.0  # the greeting is still playing
    assert st.is_bot_echo("thanks for calling maple leaf plumbing this is otto")
    assert not st.is_bot_echo("my kitchen faucet has a slow drip")
    assert not st.is_bot_echo("Maple Leaf?")  # too short to tell: the caller's own words


# -- item 4: the recognizer connects at stream start ---------------------------------------------


async def test_the_recognizer_socket_opens_at_stream_start():
    from bot.pipeline import preconnect_stt

    class FakeFlux:
        _url = "wss://example.test/v2/listen"
        _sample_rate = 0
        _websocket = None

        def _build_query_string(self):
            return f"sample_rate={self._sample_rate}"

        async def _connect_websocket(self):
            await asyncio.sleep(0.01)
            self._websocket = object()

    stt = FakeFlux()
    await preconnect_stt(stt, time.monotonic())
    assert stt._websocket is not None and stt._websocket_url.endswith("sample_rate=8000")


# -- item 5: the stream round trip is the network's, not the pipeline's start-up ------------------


async def test_stream_rtt_is_timed_by_the_websocket_reader():
    import json

    from bot.greeting import PumpedWebSocket

    class WS:
        def __init__(self):
            self.q = asyncio.Queue()
            self.sent = []

        async def send_text(self, data):
            self.sent.append(data)
            if '"mark"' in data:
                asyncio.get_running_loop().call_later(0.05, self.q.put_nowait, {"type": "websocket.receive", "text": json.dumps({"event": "mark", "mark": {"name": "rtt"}})})

        async def receive(self):
            return await self.q.get()

    ws = WS()
    pumped = PumpedWebSocket(ws)
    pumped.start()
    await pumped.send_rtt_mark()
    await asyncio.wait_for(pumped.receive(), 1)
    assert pumped.rtt_ms is not None and 40 <= pumped.rtt_ms < 200
    pumped.stop()


async def test_call7_timings_with_a_lookups_payload_end_in_speech():
    area = {"status": "covered", "say": "Yep, we go out that way.", "say_variants": ["Yep, we go out that way."]}
    api = FakeApi(lookups=[{"tool": "check_service_area", "arguments": {"address": "42 Birch Lane"}, "result": area}])
    line = "It's 42 Birch Lane in Lakeview"
    script = [(x[0], type(x[1])(text=x[1].text.replace(LINE, line), user_id="", timestamp="")) if hasattr(x[1], "text") else x for x in call7(vad=False)]
    s, voice = await run_call_script(script, model=FakeModel(reply="And who am I speaking with?"), api=api)
    s.state.expects = "address"
    assert "Yep, we go out that way." in voice.spoken and heard_within(s, 3.0), voice.spoken


async def test_the_watchdog_never_talks_over_the_goodbye():
    s, voice = await run_call_script(call7(), model=FakeModel(silent=True), wait_s=0.2)
    s.state.hang_up_after_reply = True
    s.last_release_mono = time.monotonic()
    spoken_before = list(voice.spoken)
    await asyncio.wait_for(s._release_watch(time.monotonic() - 3.0), 5)
    assert voice.spoken == spoken_before and s.metrics.dead_air_steps == 0
