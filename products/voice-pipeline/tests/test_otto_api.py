import json

import httpx
import pytest

from bot.config import Settings
from bot.fake_otto import FakeOttoServer
from bot.otto_api import OttoApi, OttoApiError, Transcript

TOKEN = "p" * 40


def api_with(fake: FakeOttoServer) -> OttoApi:
    return OttoApi(Settings(pipeline_token=TOKEN, otto_api_base="https://otto.example.test"), transport=fake.transport())


async def test_start_tool_utterance_end_follow_the_contract():
    fake = FakeOttoServer(token=TOKEN)
    api = api_with(fake)
    start = await api.start_call("v3:call-1", "+15550100222", "+15550100111", "2026-12-01T10:00:00Z")
    assert start.call_access == "allowed" and start.tools and start.max_call_seconds == 420
    result = await api.run_tool("/tools/check-availability", "v3:call-1", {"issue": "leak"})
    assert result["status"] == "ok" and result["expects"] == "time"
    tool_req = fake.requests[-1]
    assert tool_req["call_id_header"] == "v3:call-1" == tool_req["body"]["provider_call_id"]
    first = await api.utterance("v3:call-1", "user", "my sink is leaking", "2026-12-01T10:00:05Z")
    assert first.expects == "name" and first.next_question.startswith("next, ask the caller")
    # Voice v3: the answer carries the server's goals as they came.
    assert first.goals["goal"]["id"] == "name" and "why" in first.goals["goal"] and "open_goals" in first.goals
    danger = await api.utterance("v3:call-1", "user", "I smell gas", "2026-12-01T10:00:09Z")
    assert danger.emergency_severity == "life_safety" and danger.emergency_instruction
    t = Transcript()
    t.add("user", "hi")
    await api.end_call("v3:call-1", "2026-12-01T10:01:00Z", 60, "+15550100111", "caller_hangup", t.messages)
    assert fake.requests[-1]["path"] == "/pipeline/calls/ended"
    assert fake.requests[-1]["body"]["messages"][0]["role"] == "user"
    await api.aclose()


async def test_wrong_token_refused():
    fake = FakeOttoServer(token="other" * 8)
    api = api_with(fake)
    with pytest.raises(OttoApiError) as err:
        await api.start_call("v3:c", "+15550100222", "unknown", "2026-12-01T10:00:00Z")
    assert err.value.status == 401
    await api.aclose()


async def test_utterance_failure_never_stalls_the_call():
    def boom(request):
        raise httpx.ConnectTimeout("slow")

    api = OttoApi(Settings(pipeline_token=TOKEN, otto_api_base="https://otto.example.test"), transport=httpx.MockTransport(boom))
    answer = await api.utterance("v3:c", "user", "hello", "2026-12-01T10:00:00Z")
    assert answer.emergency_instruction is None and not answer.hang_up
    await api.aclose()


def test_transcript_message_shape():
    t = Transcript()
    t.add("assistant", "Hi there")
    t.add_tool_call("tc1", "check_availability", json.dumps({"issue": "leak"}))
    t.add_tool_result("tc1", "{}")
    roles = [m["role"] for m in t.messages]
    assert roles == ["assistant", "assistant", "tool"]
    assert json.loads(t.messages[1]["tool_calls"][0]["function"]["arguments"]) == {"issue": "leak"}
    assert t.messages[2]["tool_call_id"] == "tc1"


async def test_start_retries_once_on_503(monkeypatch):
    import bot.otto_api as mod

    monkeypatch.setattr(mod, "START_RETRY_S", 0.01)
    fake = FakeOttoServer(token=TOKEN, start_busy=1)
    api = api_with(fake)
    start = await api.start_call("v3:c", "+15550100222", "unknown", "2026-12-01T10:00:00Z")
    assert start.tenant_id and [r["path"] for r in fake.requests].count("/pipeline/calls/start") == 2
    fake.start_busy = 2
    with pytest.raises(OttoApiError):
        await api.start_call("v3:d", "+15550100222", "unknown", "2026-12-01T10:00:00Z")
    await api.aclose()


async def test_utterance_statuses():
    fake = FakeOttoServer(token=TOKEN)
    api = api_with(fake)
    await api.start_call("v3:e", "+15550100222", "unknown", "2026-12-01T10:00:00Z")
    for status in (402, 503):
        fake.utterance_status = status
        assert (await api.utterance("v3:e", "user", "hi", "2026-12-01T10:00:01Z")).capture_stopped
    fake.utterance_status = None
    assert (await api.utterance("v3:not-started", "user", "hi", "2026-12-01T10:00:01Z")).not_ours
    await api.aclose()
