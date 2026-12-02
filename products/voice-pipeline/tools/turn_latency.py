"""Per-turn latency of a gate call: the caller's last audio to release (Flux eager end of turn), Flux's final,
model first token, voice first byte, reply audio written (all from release, the service's own turn_metrics), and
the first bot audio at the harness's ear (from the caller's last audio).

    python tools/turn_latency.py GATE_RUN_DIR/drip
"""
import json, re, sys
from datetime import datetime


def table(d: str) -> str:
    out = []
    print = lambda s="": out.append(s)  # noqa: E731
    res = json.load(open(f"{d}/result.json"))
    t0 = res["wall_t0"]
    def ts(line):
        m = re.match(r"(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3})", line)
        return datetime.strptime(m.group(1), "%Y-%m-%d %H:%M:%S.%f").timestamp() if m else None
    ev = []
    for line in open(f"{d}/voice.log", errors="replace"):
        t = ts(line)
        if t is None: continue
        if "turn released" in line: ev.append((t, "release", line.split(" - ", 1)[1].strip()[:40]))
        elif "late final" in line: ev.append((t, "final", ""))
        elif "turn_metrics" in line: ev.append((t, "metrics", json.loads(line.split("turn_metrics ", 1)[1])))
        elif "opener played" in line: ev.append((t, "opener", ""))
        elif "still-with-you" in line: ev.append((t, "still", ""))
        elif "eager end of turn" in line.lower() and "release" not in line: ev.append((t, "eager", ""))
        elif "EndOfTurn" in line or "end of turn" in line: ev.append((t, "eot", line.split(" - ", 1)[1].strip()[:50]))
    metrics = [e[2] for e in ev if e[1] == "metrics"]
    rel = [e for e in ev if e[1] == "release"]
    print(f"{'line':<12}{'end':>7} {'release':>8}{'final':>7}{'llm1st':>7}{'ttfb':>6}{'audio':>7}{'ear':>7}  notes")
    for m in res["lines"]:
        if m["mode"] == "action" or m["line"] == "@heard": continue
        end = t0 + m["end"]
        r = next((e for e in rel if e[0] > end - 0.5), None)
        if not r: continue
        i = rel.index(r)
        met = metrics[i] if i < len(metrics) else {}
        nxt = rel[i + 1][0] if i + 1 < len(rel) else 1e18
        fin = next((e[0] for e in ev if e[1] == "final" and r[0] <= e[0] < nxt), None)
        notes = [e[1] for e in ev if e[1] in ("opener", "still") and r[0] <= e[0] < min(nxt, r[0] + 5)]
        ms = lambda x: f"{x*1000:.0f}" if x is not None else "-"
        print(f"{m['line']:<12}{m['end']:7.1f} {ms(r[0]-end):>8}{ms(fin-end if fin else None):>7}{str(met.get('llm_first_token_ms','-')):>7}{str(met.get('tts_first_byte_ms','-')):>6}{str(met.get('first_audio_ms','-')):>7}{str(m.get('caller_end_to_first_bot_audio_ms')):>7}  {' '.join(notes)} tool={met.get('tool_name')}")
    return "\n".join(out)


if __name__ == "__main__":
    sys.stdout.write(table(sys.argv[1]) + "\n")
