#!/usr/bin/env bash
# Pre-deploy gate on the real stack: real model (Telnyx inference), Deepgram Flux, Cartesia, and the real
# server code run locally. Exit 0 = pass, 1 = a check failed, 2 = can't run (a key missing; no fallback).
#
#   products/voice-pipeline/tools/gate.sh /absolute/path/to/env-file [--only drip gas ...]
#
# The env file needs TELNYX_API_KEY, DEEPGRAM_API_KEY and CARTESIA_API_KEY, plus any voice settings to test
# (OPENER_WAIT_S, LOOKUP_WAIT_S, TTS_VOICE, ...). Needs node, uv and ffmpeg on PATH.
set -euo pipefail
ENVFILE="${1:?usage: tools/gate.sh /absolute/path/to/env-file [--only scenario ...]}"
shift
[ -r "$ENVFILE" ] || { echo "GATE REFUSED: can't read $ENVFILE"; exit 2; }
HERE="$(cd "$(dirname "$0")" && pwd)"
VOICE="$(dirname "$HERE")"
SERVER="$(dirname "$VOICE")/ai-front-office"
for tool in node npm uv ffmpeg; do
  command -v "$tool" >/dev/null || { echo "GATE REFUSED: $tool not on PATH"; exit 2; }
done
set -a
# shellcheck disable=SC1090
. "$ENVFILE"
set +a
[ -d "$SERVER/node_modules" ] || (cd "$SERVER" && npm ci --silent --no-audit --no-fund)
(cd "$VOICE" && uv sync --frozen --quiet)
BASE="${GATE_WORK:-${TMPDIR:-/tmp}/otto-gate}"
WORK="$BASE/run-$(date +%Y%m%d-%H%M%S)"
cd "$VOICE"
exec uv run --frozen python tools/gate.py --work "$WORK" --audio "$BASE/audio" "$@"
