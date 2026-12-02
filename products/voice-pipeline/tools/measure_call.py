"""Measure a two-channel call recording the way the caller hears it (voice v8, fix 7).

    python3 tools/measure_call.py recording.mp3 [--otto-channel 0]

The standard is the far-end recording from the test caller, not our own leg. Prints:
caller-end to Otto's first sound (median, p95, worst), caller-end to real content
(the first Otto stretch of 0.8 s or more), silences over 400 ms inside Otto's turns,
stand-alone fragments under 0.8 s, Otto's talk share, and the loudness spread of
Otto's turns. Needs ffmpeg on PATH. Based on scratchpad pipeline/gaps.py.
"""

from __future__ import annotations

import argparse
import array
import math
import statistics
import subprocess
import sys

RATE = 8000
FRAME = RATE // 100  # 10 ms
# Otto's leg carries comfort noise around -42 dBFS; the test caller's leg is digital silence
# between words, and quieter speech.
OTTO_THRESH_DB = -38.0
CALLER_THRESH_DB = -52.0
THRESH_DB = OTTO_THRESH_DB
MIN_SPEECH_S = 0.12
MERGE_GAP_S = 0.25  # pauses between words shorter than this are one stretch
FRAGMENT_S = 0.8
INNER_SILENCE_S = 0.4
TURN_GAP_S = 1.5  # Otto stretches closer than this with no caller between are one turn


def channel_pcm(path: str, channel: int) -> array.array:
    out = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-af", f"pan=mono|c0=c{channel}", "-ar", str(RATE), "-f", "s16le", "-"],
        capture_output=True, check=True,
    ).stdout
    a = array.array("h")
    a.frombytes(out[: len(out) - len(out) % 2])
    return a


def frame_db(pcm: array.array) -> list[float]:
    out = []
    for i in range(0, len(pcm) - FRAME + 1, FRAME):
        chunk = pcm[i : i + FRAME]
        rms = math.sqrt(sum(x * x for x in chunk) / FRAME)
        out.append(20 * math.log10(rms / 32768) if rms > 0 else -90.0)
    return out


def stretches(db: list[float], thresh: float = OTTO_THRESH_DB) -> list[tuple[float, float]]:
    """(start, end) seconds of sound, short gaps merged, blips dropped."""
    segs: list[list[float]] = []
    for i, v in enumerate(db):
        t = i * 0.01
        if v > thresh:
            if segs and t - segs[-1][1] <= MERGE_GAP_S:
                segs[-1][1] = t + 0.01
            else:
                segs.append([t, t + 0.01])
    return [(a, b) for a, b in segs if b - a >= MIN_SPEECH_S]


def seg_db(db: list[float], seg: tuple[float, float]) -> float:
    vals = [10 ** (v / 10) for v in db[int(seg[0] * 100) : int(seg[1] * 100)] if v > THRESH_DB]
    return 10 * math.log10(sum(vals) / len(vals)) if vals else -90.0


def pct(values: list[float], p: float) -> float:
    s = sorted(values)
    return s[min(len(s) - 1, int(round(p * (len(s) - 1))))]


def measure(path: str, otto_ch: int = 0) -> dict:
    o_db, c_db = frame_db(channel_pcm(path, otto_ch)), frame_db(channel_pcm(path, 1 - otto_ch))
    otto, caller = stretches(o_db, OTTO_THRESH_DB), stretches(c_db, CALLER_THRESH_DB)
    events = sorted([(a, b, "otto") for a, b in otto] + [(a, b, "caller") for a, b in caller])
    first_sound, real_content = [], []
    for i, (a, b, who) in enumerate(events):
        if who != "caller":
            continue
        nxt = next((e for e in events[i + 1 :] if e[2] == "caller" or e[2] == "otto"), None)
        if nxt is None or nxt[2] != "otto":
            continue
        first_sound.append(nxt[0] - b)
        later = [e for e in events[i + 1 :]]
        content = next((e for e in later if e[2] == "otto" and e[1] - e[0] >= FRAGMENT_S), None)
        stop = next((e for e in later if e[2] == "caller"), None)
        if content and (stop is None or content[0] < stop[0]):
            real_content.append(content[0] - b)
    # Otto turns: consecutive Otto stretches with no caller sound between and gaps under TURN_GAP_S.
    turns: list[list[tuple[float, float]]] = []
    prev_who = None
    for a, b, who in events:
        if who == "otto":
            if prev_who == "otto" and turns and a - turns[-1][-1][1] < TURN_GAP_S:
                turns[-1].append((a, b))
            else:
                turns.append([(a, b)])
        prev_who = who
    inner = [(t[k][1], t[k + 1][0] - t[k][1]) for t in turns for k in range(len(t) - 1) if t[k + 1][0] - t[k][1] > INNER_SILENCE_S]
    # A fragment: a short stretch standing alone, silence of 0.3 s or more on both sides.
    fragments = []
    for t in turns:
        for k, (a, b) in enumerate(t):
            before = a - t[k - 1][1] if k > 0 else 9.0
            after = t[k + 1][0] - b if k + 1 < len(t) else 9.0
            if b - a < FRAGMENT_S and len(t) > 1 and before >= 0.3 and after >= 0.3:
                fragments.append((a, b - a))
    otto_s, caller_s = sum(b - a for a, b in otto), sum(b - a for a, b in caller)
    levels = [seg_db(o_db, (t[0][0], t[-1][1])) for t in turns]
    return {
        "first_sound": first_sound,
        "real_content": real_content,
        "inner_silences": inner,
        "fragments": fragments,
        "talk_share": otto_s / (otto_s + caller_s) if otto_s + caller_s else 0.0,
        "loudness_spread_db": (max(levels) - min(levels)) if levels else 0.0,
        "longest_turn_s": max((t[-1][1] - t[0][0] for t in turns), default=0.0),
    }


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("recording")
    p.add_argument("--otto-channel", type=int, default=0)
    m = measure(p.parse_args().recording, p.parse_args().otto_channel)
    fs, rc = m["first_sound"], m["real_content"]
    if fs:
        print(f"caller-end -> Otto first sound: median {statistics.median(fs):.2f}s  p95 {pct(fs, 0.95):.2f}s  worst {max(fs):.2f}s  ({len(fs)} exchanges)")
    if rc:
        print(f"caller-end -> real content:     median {statistics.median(rc):.2f}s  p95 {pct(rc, 0.95):.2f}s  worst {max(rc):.2f}s")
    print(f"silences inside Otto turns > {INNER_SILENCE_S}s: " + (", ".join(f"{d:.2f}s at {t:.1f}" for t, d in m["inner_silences"]) or "none"))
    print(f"stand-alone fragments < {FRAGMENT_S}s: {len(m['fragments'])}" + ("  (" + ", ".join(f"{d:.2f}s at {t:.1f}" for t, d in m["fragments"]) + ")" if m["fragments"] else ""))
    print(f"Otto talk share: {m['talk_share'] * 100:.0f}%   longest Otto turn: {m['longest_turn_s']:.1f}s   loudness spread across turns: {m['loudness_spread_db']:.1f} dB")


if __name__ == "__main__":
    sys.exit(main())
