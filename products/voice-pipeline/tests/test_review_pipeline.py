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


async def _enforce(s, text, *, state_kw=None):
    """Run one model reply through a StyleEnforcer wired like the call's."""
    from pipecat.frames.frames import LLMFullResponseEndFrame, LLMFullResponseStartFrame, LLMTextFrame

    from bot.metrics import CallMetrics
    from bot.processors import StyleEnforcer

    for k, v in (state_kw or {}).items():
        setattr(s.state, k, v)
    enf = StyleEnforcer(s.state, CallMetrics(), on_reply_done=s.on_reply_done, ledger=s.ledger, facts=s.facts)
    out = []

    async def push(frame, direction=FrameDirection.DOWNSTREAM):
        out.append(frame)

    enf.push_frame = push
    for f in (LLMFullResponseStartFrame(), LLMTextFrame(text + " "), LLMFullResponseEndFrame()):
        await enf.process_frame(f, FrameDirection.DOWNSTREAM)
    return " ".join(getattr(f, "text", "") for f in out if type(f).__name__ == "AggregatedTextFrame")


async def test_v4_t6a_one_question_per_caller_turn_and_no_reprompt_after_it():
    s = session()
    s.goals.update({"goal": {"id": "question_1", "about": "pets", "why": "x", "expects": "free"}, "open_goals": ["question_1"]})
    notes = []

    class Tap:
        async def push_frame(self, frame, direction=None):
            notes.append(frame)

    s.tap = Tap()
    first = await _enforce(s, "So one thing I note for Dale before a visit, do you have any pets at home?")
    assert first.endswith("pets at home?") and s.state.asked_since_caller
    # A second pass in the same caller turn (no question of its own) is not said, and no re-prompt fires.
    second = await _enforce(s, "One thing before I let you go.")
    assert second == "" and notes == []
    # The caller answers: a new turn may ask again.
    s._utterances.put_nowait = lambda item: None
    await s.on_user_line("One small dog.")
    assert not s.state.asked_since_caller


async def test_v4_t6b_one_goodbye_from_one_source():
    s = session()
    said = await _enforce(s, "Have a good one, Sam.")
    assert "good one" in said and s.state.goodbye_said
    # The server's hang-up arrives after the model's own goodbye: no second goodbye note.
    from bot.otto_api import UtteranceAnswer

    notes = []

    class Tap:
        async def push_frame(self, frame, direction=None):
            notes.append(frame)

    s.tap = Tap()
    await s.act_on(UtteranceAnswer(next_question='Say: "Thanks for calling. Bye!"', hang_up=True))
    assert notes == [] and s.state.hang_up_after_reply
    # Anything the model still produces is not spoken.
    assert await _enforce(s, "Thanks for calling, Sam. Take care.") == ""
    for t in s._tasks + [s._goodbye_task]:
        if t:
            t.cancel()


async def test_v4_t6c_an_echo_is_not_a_reply():
    s = session()
    s.goals.update({"goal": {"id": "recap", "about": "wrap up", "why": "x", "expects": "free"}, "open_goals": ["recap"]})
    s.state.last_user_text = "One small dog."
    notes = []

    class Tap:
        async def push_frame(self, frame, direction=None):
            notes.append(frame)

    s.tap = Tap()
    assert await _enforce(s, "One small dog.", state_kw={"last_user_text": "One small dog."}) == ""
    await asyncio.sleep(0.4)  # the empty reply is looked at again shortly (a tool call may follow)
    assert len(notes) == 1  # then it gets the re-prompt (then the bank)
    assert await _enforce(s, "A small dog, okay.", state_kw={"last_user_text": "One small dog."}) != ""


async def test_v4_an_empty_reply_that_was_a_tool_call_gets_no_repair_and_one_say_per_lookup():
    s = session()
    s.goals.update({"goal": {"id": "times", "about": "a time", "why": "x", "expects": "time"}, "open_goals": ["times"]})
    notes = []

    class Tap:
        async def push_frame(self, frame, direction=None):
            notes.append(frame)

    s.tap = Tap()
    await s.on_reply_done(False, False, "")
    s.on_tools_started(2)  # the tool call's start lands just after the empty text
    await asyncio.sleep(0.4)
    assert notes == []
    s.llm = type("L", (), {"push_frame": staticmethod(lambda *a, **k: asyncio.sleep(0))})()
    s._utterances.put_nowait = lambda item: None
    say = {"status": "ok", "say": "Okay, I've got tomorrow at 8 AM or 1 PM."}
    assert await s.on_tool_result("check_availability", dict(say), 5, "a") is not None
    assert await s.on_tool_result("check_availability", dict(say), 5, "b") is None  # the same lookup twice: said once


async def test_v4_the_same_lookup_answer_is_said_once_a_call():
    s = session()
    s.llm = type("L", (), {"push_frame": staticmethod(lambda *a, **k: asyncio.sleep(0))})()
    s._utterances.put_nowait = lambda item: None
    covered = {"status": "covered", "say": "Good news, you're in our area.", "say_variants": ["Good news, you're in our area.", "Okay, good, that's in our area."]}
    s.on_tools_started(1)
    assert await s.on_tool_result("check_service_area", dict(covered), 5, "a") is not None
    s.on_tools_started(1)
    assert await s.on_tool_result("check_service_area", dict(covered), 5, "b") is None
    s.on_tools_started(1)
    assert await s.on_tool_result("check_service_area", {"status": "outside", "say": "That might be outside where we usually go."}, 5, "c") is not None
