"""The shop's tools, as the model sees them, run as POSTs to the Node server.

Each call goes to the tool's /tools/* path with the pipeline token and
x-otto-call-id, body = the model's arguments plus provider_call_id. The server's
answer (status, say, next_question, wrap_up ...) goes back to the model as is.
"""

from __future__ import annotations

import json
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

import httpx
from loguru import logger
from pipecat.adapters.llm.schemas.function_schema import FunctionSchema
from pipecat.adapters.llm.schemas.tools_schema import ToolsSchema
from pipecat.frames.frames import FunctionCallResultProperties

from .otto_api import OttoApi, OttoApiError, ToolSpec, Transcript

# The answer the model gets when the server can't be reached: it must not invent one.
TOOL_FAILED = {"status": "unavailable", "say": "Sorry, I can't pull that up right now. Someone from the shop will call you back."}

RESULT_NOTE = "This is the answer. Tell the caller now, briefly, then make your move. Don't say one sec again."
# When the service already spoke the result's say line (the fast path), the model
# carries on from it in the same breath.
SAID_NOTE = (
    "The caller is hearing already_said right now. Don't repeat it or any part of it. Carry straight on from it "
    "in the same breath: the move the STATE note asks for (offering the two times as a choice, the next goal, or the "
    "wrap-up and goodbye if wrap_up or a limit says so), in your own words. After two times were offered, the only "
    "follow-on is the choice question; never pick one for them or say a time works for you."
)


# The model asked for a lookup the office already ran and the caller already heard.
OFFICE_NOTE = "The office already looked this up and the caller heard the answer. Don't repeat it; carry on with your move."


@dataclass(frozen=True)
class FastReply:
    """What the service said itself the moment a tool answered: `spoken` went
    straight to the voice; `run_llm` is whether the model still has a turn."""

    spoken: str
    run_llm: bool

# Arguments the service fills itself; the model never sees them.
_SERVICE_FIELDS = {"provider_call_id"}


def tools_schema(tools: list[ToolSpec]) -> ToolsSchema:
    standard = []
    for t in tools:
        props = dict((t.parameters or {}).get("properties") or {})
        required = [r for r in (t.parameters or {}).get("required") or [] if r not in _SERVICE_FIELDS]
        for f in _SERVICE_FIELDS:
            props.pop(f, None)
        standard.append(FunctionSchema(name=t.name, description=t.description, properties=props, required=required))
    return ToolsSchema(standard_tools=standard)


def make_tool_handler(
    api: OttoApi,
    spec: ToolSpec,
    call_id: str,
    transcript: Transcript,
    on_result: Callable[..., Awaitable[FastReply | None]] | None = None,
    run_now: Callable[[], Awaitable[None]] | None = None,
    spoke_already: Callable[[], bool] | None = None,
    precheck: Callable[[str, dict], dict | None] | None = None,
):
    async def handler(params) -> None:
        args = dict(params.arguments or {})
        for f in _SERVICE_FIELDS:
            args.pop(f, None)
        cached = precheck(spec.name, args) if precheck is not None else None
        if cached is not None:
            # Voice v6 (G2): the server already ran this lookup and the caller heard it.
            logger.info(f"tool={spec.name} answered from the office's own lookup (no second lookup)")
            transcript.add_tool_call(params.tool_call_id, spec.name, json.dumps(args))
            transcript.add_tool_result(params.tool_call_id, json.dumps(cached))
            await params.result_callback({**cached, "note_for_assistant": OFFICE_NOTE})
            return
        transcript.add_tool_call(params.tool_call_id, spec.name, json.dumps(args))
        started = time.monotonic()
        try:
            result = await api.run_tool(spec.path, call_id, args)
        except (OttoApiError, httpx.HTTPError) as e:
            logger.warning(f"tool={spec.name} failed: {type(e).__name__}")
            result = dict(TOOL_FAILED)
        ms = int((time.monotonic() - started) * 1000)
        logger.info(f"tool={spec.name} ms={ms} status={result.get('status', '-')}")
        transcript.add_tool_result(params.tool_call_id, json.dumps(result))
        fast = await on_result(spec.name, result, ms, params.tool_call_id) if on_result is not None else None
        if fast is not None:
            # The service is already saying the result (fast path). The model starts
            # on its move the moment the result is in its context (run_now), not once
            # the line has played: it follows in the same breath.
            payload = {**result, "already_said": fast.spoken, "note_for_assistant": SAID_NOTE}
            if fast.run_llm and run_now is not None:
                await params.result_callback(payload, properties=FunctionCallResultProperties(run_llm=False, on_context_updated=run_now))
            else:
                await params.result_callback(payload, properties=FunctionCallResultProperties(run_llm=fast.run_llm))
            return
        if spec.name == "save_intake" and spoke_already is not None and spoke_already() and not _needs_follow_up(result):
            # T5: the wrap-up was already spoken in this reply; the save runs behind it
            # and needs no second model pass (a second pass said "One thing before I
            # let you go" and asked the pets question again on real call 4).
            await params.result_callback({**result, "note_for_assistant": "Saved. Already said: nothing to add."}, properties=FunctionCallResultProperties(run_llm=False))
            return
        # The model tends to say "one sec" again after the answer is in: tell it not to.
        await params.result_callback({**result, "note_for_assistant": RESULT_NOTE})

    return handler


def _needs_follow_up(result: dict) -> bool:
    """A save answer the model must act on: an emergency, a step to take, a failure."""
    return bool(result.get("emergency") or result.get("instruction") or result.get("next_step") or result.get("ok") is False)


def register_tools(llm, api: OttoApi, tools: list[ToolSpec], call_id: str, transcript: Transcript, on_result=None, run_now=None, spoke_already=None, precheck=None) -> None:
    for spec in tools:
        llm.register_function(spec.name, make_tool_handler(api, spec, call_id, transcript, on_result, run_now, spoke_already, precheck), timeout_secs=15)
