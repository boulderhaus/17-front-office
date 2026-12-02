"""Review items D1-D4, at the level of Pipecat's own processors."""

import asyncio

from pipecat.frames.frames import FunctionCallResultProperties, LLMContextFrame, LLMMessagesAppendFrame, OutputAudioRawFrame, TTSAudioRawFrame
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair
from pipecat.processors.frame_processor import FrameDirection
from pipecat.tests.utils import run_test

from bot.config import Settings
from bot.goals import REPROMPT_NOTE
from bot.otto_api import CallStart
from bot.pipeline import CallSession


def session() -> CallSession:
    s = CallSession(settings=Settings(), api=None, control=None, call_id="v3:c", from_number="unknown", to_number="+15550100222")  # type: ignore[arg-type]
    s.start = CallStart.from_json({"owner_name": "Dale"})
    return s


async def test_review_d1_the_retry_note_from_the_caller_tap_runs_the_model():
    """D1: the "you reacted but didn't move" note enters at the head of the pipeline
    (the caller tap, user turn closed). The user aggregator turns it into a model run."""
    user_agg, _assistant = LLMContextAggregatorPair(LLMContext())
    down, _up = await run_test(
        user_agg,
        frames_to_send=[LLMMessagesAppendFrame(messages=[{"role": "system", "content": REPROMPT_NOTE}], run_llm=True)],
        expected_down_frames=None,
    )
    runs = [f for f in down if isinstance(f, LLMContextFrame)]
    assert len(runs) == 1
    ctx = runs[0].context
    assert ctx.get_messages()[-1]["content"] == REPROMPT_NOTE


async def test_review_d2_after_a_fast_line_the_model_always_gets_a_pass():
    """D2: every fast-path line is followed by a model pass: run_llm is always on, the
    handler hands Pipecat run_now, run_now pushes the context to the model, and the
    model service runs on a context frame from either direction."""
    s = session()
    s.llm = type("L", (), {"push_frame": staticmethod(lambda *a, **k: asyncio.sleep(0))})()
    s._utterances.put_nowait = lambda item: None
    for result in (
        {"status": "covered", "say": "Good news, you're in our area."},
        {"status": "ok", "say": "Okay, I've got tomorrow at 8 AM or 1 PM.", "next_question": 'next, ask the caller: "Which one?"'},
        {"ok": False, "status": "limit_reached", "say": "Let me have Dale follow up on that on the call back."},
        {"status": "covered", "say": "Good news.", "wrap_up": True},
    ):
        fast = s.fast_reply(result)
        assert fast is not None and fast.run_llm is True
    pushed = []

    class Agg:
        async def push_context_frame(self, direction):
            pushed.append(direction)

    s.assistant_agg = Agg()
    s.on_tools_started(1)
    await s.on_tool_result("check_service_area", {"status": "covered", "say": "Good news, you're in our area."}, 50, "tc")
    await s.run_model_now()
    assert pushed == [FrameDirection.UPSTREAM]
    # The model service itself runs on an upstream context frame (how Pipecat's own
    # aggregator triggers a run after a tool result).
    from pipecat.services.openai.llm import OpenAILLMService

    llm = OpenAILLMService(api_key="x", settings=OpenAILLMService.Settings(model="m"))
    ran = []

    async def fake_process(context):
        ran.append(context)

    llm._process_context = fake_process
    await run_test(llm, frames_to_send=[LLMContextFrame(context=LLMContext())], frames_to_send_direction=FrameDirection.UPSTREAM, expected_up_frames=None, expected_down_frames=None)
    assert len(ran) == 1


async def test_review_d3_two_tools_in_one_turn_get_one_follow_up():
    s = session()
    s.llm = type("L", (), {"push_frame": staticmethod(lambda *a, **k: asyncio.sleep(0))})()
    s._utterances.put_nowait = lambda item: None
    pushed = []

    class Agg:
        async def push_context_frame(self, direction):
            pushed.append(direction)

    s.assistant_agg = Agg()
    s.on_tools_started(2)
    await s.on_tool_result("check_service_area", {"status": "covered", "say": "Good news, you're in our area."}, 50, "a")
    await s.run_model_now()  # the first result's callback: the group isn't done
    assert pushed == []
    await s.on_tool_result("check_availability", {"status": "ok", "say": "Okay, I've got tomorrow at 8 AM or 1 PM."}, 60, "b")
    await s.run_model_now()
    await s.run_model_now()  # a late callback from the first result
    assert pushed == [FrameDirection.UPSTREAM]
    # A group whose last result has no say line: Pipecat's own run is the one follow-up.
    s.on_tools_started(2)
    await s.on_tool_result("check_service_area", {"status": "covered", "say": "Yep, we go out that way."}, 50, "c")
    await s.on_tool_result("save_intake", {"status": "saved"}, 50, "d")
    await s.run_model_now()
    assert pushed == [FrameDirection.UPSTREAM]


async def test_review_d4_a_fast_line_queues_behind_the_hold_clip():
    """D4: the clip and the line reach the output transport as one ordered stream
    (the transport plays its audio queue in order), so the line follows the clip."""
    from bot.acks import HOLD_LINES, AckLibrary
    from bot.metrics import CallMetrics
    from bot.processors import VoiceOut
    from bot.state import CallState

    state = CallState(tool_running=True)
    lib = AckLibrary(voice_key="t", renderer=None, cache_dir=None)  # type: ignore[arg-type]
    lib.clips = {t: b"\x10\x27" * 800 for t in HOLD_LINES}
    vo = VoiceOut(state, lib, CallMetrics())
    out = []

    async def push(frame, direction=FrameDirection.DOWNSTREAM):
        out.append(frame)

    vo.push_frame = push
    hold = asyncio.create_task(vo.play_hold(["check_service_area"], delay_s=0.0, second_after_s=0))
    await asyncio.sleep(0)
    await hold
    await vo.process_frame(TTSAudioRawFrame(audio=b"\x10\x27" * 800, sample_rate=8000, num_channels=1, context_id="x"), FrameDirection.DOWNSTREAM)
    kinds = [type(f).__name__ for f in out]
    assert kinds == ["OutputAudioRawFrame", "TTSAudioRawFrame"]
