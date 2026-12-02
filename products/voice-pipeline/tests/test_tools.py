from types import SimpleNamespace

from bot.config import Settings
from bot.fake_otto import FAKE_TOOLS, FakeOttoServer
from bot.otto_api import CallStart, OttoApi, Transcript
from bot.tools import RESULT_NOTE, make_tool_handler, tools_schema

TOKEN = "p" * 40


def test_schema_hides_service_fields():
    start = CallStart.from_json({"tools": FAKE_TOOLS + [{"name": "x", "path": "/tools/x", "parameters": {"type": "object", "properties": {"provider_call_id": {"type": "string"}}, "required": ["provider_call_id"]}}]})
    schema = tools_schema(start.tools)
    names = [f.name for f in schema.standard_tools]
    assert names == ["check_availability", "check_service_area", "save_intake", "x"]
    assert schema.standard_tools[3].properties == {} and schema.standard_tools[3].required == []


def test_non_tool_paths_dropped():
    assert CallStart.from_json({"tools": [{"name": "hangup", "path": "/hangup"}]}).tools == []


async def test_handler_posts_and_returns_answer():
    fake = FakeOttoServer(token=TOKEN)
    api = OttoApi(Settings(pipeline_token=TOKEN, otto_api_base="https://o.example.test"), transport=fake.transport())
    spec = CallStart.from_json({"tools": FAKE_TOOLS}).tools[0]
    transcript = Transcript()
    seen = {}

    async def on_result(name, result, ms, tool_call_id=None):
        seen["name"] = name

    got = {}

    async def callback(result):
        got.update(result)

    handler = make_tool_handler(api, spec, "v3:c1", transcript, on_result)
    await handler(SimpleNamespace(arguments={"issue": "leak", "provider_call_id": "spoofed"}, tool_call_id="tc", result_callback=callback))
    assert fake.requests[-1]["body"] == {"issue": "leak", "provider_call_id": "v3:c1"}
    assert got["status"] == "ok" and got["note_for_assistant"] == RESULT_NOTE
    assert seen["name"] == "check_availability"
    assert [m["role"] for m in transcript.messages] == ["assistant", "tool"]
    await api.aclose()


async def test_v4_t5_a_save_after_the_spoken_wrap_up_gets_no_second_pass():
    from bot.tools import make_tool_handler

    fake = FakeOttoServer(token=TOKEN)
    api = OttoApi(Settings(pipeline_token=TOKEN, otto_api_base="https://o.example.test"), transport=fake.transport())
    spec = [t for t in CallStart.from_json({"tools": FAKE_TOOLS}).tools if t.name == "save_intake"][0]
    calls = []

    async def callback(result, properties=None):
        calls.append(properties)

    handler = make_tool_handler(api, spec, "v3:c1", Transcript(), None, None, spoke_already=lambda: True)
    await handler(SimpleNamespace(arguments={"issue": "drip"}, tool_call_id="tc", result_callback=callback))
    assert calls[-1] is not None and calls[-1].run_llm is False
    # Nothing said yet in that reply: the model still speaks after the save.
    handler = make_tool_handler(api, spec, "v3:c1", Transcript(), None, None, spoke_already=lambda: False)
    await handler(SimpleNamespace(arguments={"issue": "drip"}, tool_call_id="tc2", result_callback=callback))
    assert calls[-1] is None or calls[-1].run_llm is not False
