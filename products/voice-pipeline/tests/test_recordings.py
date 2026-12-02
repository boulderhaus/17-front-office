"""The shop's call recordings add-on (server record_call): parsed, and recording starts only when it is on."""

from bot.config import Settings
from bot.otto_api import CallStart
from bot.pipeline import records_call


def _start(**extra) -> CallStart:
    return CallStart.from_json({
        "tenant_id": "shop", "call_access": "allowed", "greeting": "Thanks for calling Sample Plumbing, calls are recorded. How can I help?",
        "greeting_variants": ["Thanks for calling Sample Plumbing, calls are recorded, this is Otto. How can I help?"], **extra,
    })


def test_record_call_parsed_default_false():
    assert _start().record_call is False
    assert _start(record_call=True).record_call is True
    # Only a real true turns it on.
    assert _start(record_call="yes").record_call is False


def test_records_only_with_the_add_on_and_a_current_greeting():
    settings = Settings()
    on = _start(record_call=True)
    assert records_call(settings, on, None) is True
    assert records_call(settings, on, "Thanks for calling Sample Plumbing, calls are recorded, this is Otto. How can I help?") is True
    # A greeting cached before recordings were on (no notice) never starts a recording.
    assert records_call(settings, on, "Thanks for calling Sample Plumbing, this is Otto. How can I help?") is False
    assert records_call(settings, _start(), None) is False
    assert records_call(settings, _start(record_call=True, call_access="blocked_daily_limit"), None) is False


def test_lab_recording_unchanged():
    lab = Settings(lab_record=True, lab_record_tenant_ids=("shop",), telnyx_api_key="x")
    assert records_call(lab, _start(), None) is True
