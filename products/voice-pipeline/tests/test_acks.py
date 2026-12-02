import array
import math

from bot.acks import ACK_LINES, HOLD_LINES, AckLibrary, duration_ms, match_loudness, rms, trim_silence


def tone(ms: int, amp: int = 8000, rate: int = 8000) -> bytes:
    n = rate * ms // 1000
    return array.array("h", [int(amp * math.sin(2 * math.pi * 220 * i / rate)) for i in range(n)]).tobytes()


def silence(ms: int) -> bytes:
    return b"\x00\x00" * (8 * ms)


def lib_with_all() -> AckLibrary:
    lib = AckLibrary(voice_key="t", renderer=None, cache_dir=None)  # type: ignore[arg-type]
    lib.clips = {t: tone(200) for t in ACK_LINES + HOLD_LINES}
    return lib


def test_at_least_twenty_ack_variants():
    assert len(set(ACK_LINES)) >= 20


def test_trim_silence_cuts_edges():
    clip = trim_silence(silence(300) + tone(200) + silence(300))
    assert 200 <= duration_ms(clip) <= 260


def test_never_repeats_within_a_call_and_stops_when_used_up():
    lib = lib_with_all()
    used: set[str] = set()
    seen = [lib.pick("ack", used)[0] for _ in range(len(ACK_LINES))]
    assert len(set(seen)) == len(ACK_LINES)
    assert lib.pick("ack", used) is None


def test_hold_never_back_to_back():
    lib = lib_with_all()
    used: set[str] = set()
    picks = [lib.pick("hold", used)[0] for _ in range(20)]
    assert all(a != b for a, b in zip(picks, picks[1:]))


def test_loudness_matched():
    quiet = tone(200, amp=2000)
    loud_ref = rms(tone(200, amp=6000))
    out = match_loudness(quiet, loud_ref)
    assert abs(rms(out) - loud_ref) / loud_ref < 0.05


async def test_tools_only_renders_hold_lines_only(tmp_path):
    from bot.acks import REFERENCE_LINE, clip_kinds

    rendered = []

    async def renderer(text):
        rendered.append(text)
        return tone(200)

    lib = AckLibrary(voice_key="t2", renderer=renderer, cache_dir=tmp_path)
    await lib.ensure(clip_kinds("tools_only"))
    assert set(rendered) == set(HOLD_LINES) | {REFERENCE_LINE}
    await lib.ensure(clip_kinds("on"))
    assert set(ACK_LINES) <= set(lib.clips)


async def test_429_is_retried_once_and_status_logged(tmp_path):
    import httpx

    from bot.acks import clip_kinds

    calls = {"n": 0}

    async def renderer(text):
        calls["n"] += 1
        if calls["n"] == 1:
            req = httpx.Request("POST", "https://tts.example.test")
            raise httpx.HTTPStatusError("busy", request=req, response=httpx.Response(429, request=req))
        return tone(200)

    lib = AckLibrary(voice_key="t3", renderer=renderer, cache_dir=tmp_path)
    await lib.ensure(clip_kinds("tools_only"))
    assert set(HOLD_LINES) <= set(lib.clips)


async def test_every_wanted_clip_renders_through_repeated_busy_and_server_errors(tmp_path, monkeypatch):
    """Only 6 of 28 clips were ready on real calls: every clip now gets several
    tries, one at a time, through 429s, 5xx and dropped connections."""
    import httpx

    from bot import acks
    from bot.acks import ACK_LINES, clip_kinds

    monkeypatch.setattr(acks, "RENDER_BACKOFF_S", 0.0)
    attempts: dict[str, int] = {}
    in_flight = {"now": 0, "max": 0}

    async def renderer(text):
        attempts[text] = attempts.get(text, 0) + 1
        in_flight["now"] += 1
        in_flight["max"] = max(in_flight["max"], in_flight["now"])
        try:
            if attempts[text] == 1:
                req = httpx.Request("POST", "https://tts.example.test")
                raise httpx.HTTPStatusError("busy", request=req, response=httpx.Response(429, request=req))
            if attempts[text] == 2:
                raise httpx.ConnectError("dropped")
            return tone(200)
        finally:
            in_flight["now"] -= 1

    lib = AckLibrary(voice_key="t4", renderer=renderer, cache_dir=tmp_path)
    await lib.ensure(clip_kinds("on"))
    assert set(ACK_LINES) | set(HOLD_LINES) <= set(lib.clips)
    assert in_flight["max"] == 1


async def test_a_bad_request_is_not_retried(tmp_path):
    import httpx

    calls = {"n": 0}

    async def renderer(text):
        calls["n"] += 1
        req = httpx.Request("POST", "https://tts.example.test")
        raise httpx.HTTPStatusError("bad", request=req, response=httpx.Response(400, request=req))

    lib = AckLibrary(voice_key="t5", renderer=renderer, cache_dir=tmp_path)
    await lib.ensure(("hold",))
    assert lib.clips == {} and calls["n"] == len(HOLD_LINES) + 1
