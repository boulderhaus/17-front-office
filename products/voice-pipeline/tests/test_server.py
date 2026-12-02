import os

os.environ.setdefault("OTTO_API_BASE", "fake")
os.environ.setdefault("PIPELINE_TOKEN", "t" * 40)

from fastapi.testclient import TestClient  # noqa: E402

from bot.server import app, texml_for  # noqa: E402


def test_texml_streams_then_redirects():
    xml = texml_for("voice.example.test", "https://callotto.co")
    assert '<Stream url="wss://voice.example.test/ws" bidirectionalMode="rtp" bidirectionalCodec="PCMU"/>' in xml
    assert xml.index("</Connect>") < xml.index("<Redirect")
    assert "https://callotto.co/texml/pipeline-fallback" in xml


def test_routes():
    with TestClient(app) as client:
        assert client.get("/health").json()["ok"] is True
        res = client.post("/texml", headers={"host": "voice.example.test"})
        assert res.status_code == 200
        assert res.headers["content-type"].startswith("application/xml")
        assert "wss://voice.example.test/ws" in res.text
