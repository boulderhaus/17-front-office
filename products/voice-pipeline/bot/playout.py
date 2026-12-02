"""Telnyx playout confirmation (voice v5, item 4).

Real call 5 measured about 0.7 s (1.1 s on the first reply) between the service
writing reply audio and the caller hearing it, and nothing in our logs could say
where it went. Telnyx's bidirectional stream takes "mark" frames: sent after a
media frame, the same mark comes back when the media ahead of it has finished
playing (at once when nothing is queued). So:

- at stream start one mark with nothing queued: its echo is the websocket round
  trip to Telnyx and back (logged once per call as stream_rtt_ms);
- behind each turn's first reply audio one mark (VoiceOut): its echo, less the
  audio ahead of it, is the network both ways plus Telnyx's own playout queue
  (telnyx_playout_ms on the turn line).

The serializer below is Pipecat's Telnyx serializer that also reads mark echoes
(Pipecat's drops every event but media and dtmf).
"""

from __future__ import annotations

import json
import time
from collections.abc import Callable

from loguru import logger
from pipecat.frames.frames import Frame
from pipecat.serializers.telnyx import TelnyxFrameSerializer

RTT_MARK = "rtt"


class MarkingTelnyxSerializer(TelnyxFrameSerializer):
    def __init__(self, *args, on_mark: Callable[[str], None] | None = None, **kwargs):
        super().__init__(*args, **kwargs)
        self.on_mark = on_mark
        self.rtt_sent_mono = 0.0
        self.rtt_ms: int | None = None

    async def deserialize(self, data: str | bytes) -> Frame | None:
        if isinstance(data, (str, bytes)) and b'"mark"' in (data if isinstance(data, bytes) else data.encode()):
            try:
                message = json.loads(data)
            except (json.JSONDecodeError, UnicodeDecodeError):
                message = None
            if isinstance(message, dict) and message.get("event") == "mark":
                name = str((message.get("mark") or {}).get("name") or "")
                self.mark_echoed(name)
                return None
        return await super().deserialize(data)

    def mark_echoed(self, name: str, now: float | None = None) -> None:
        now = time.monotonic() if now is None else now
        if name == RTT_MARK and self.rtt_sent_mono and self.rtt_ms is None:
            self.rtt_ms = int(round((now - self.rtt_sent_mono) * 1000))
            logger.info(f"stream_rtt_ms={self.rtt_ms} (mark round trip to Telnyx, nothing queued)")
            return
        if self.on_mark is not None:
            self.on_mark(name)


def rtt_mark() -> dict:
    return {"event": "mark", "mark": {"name": RTT_MARK}}
