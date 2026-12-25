"""Read only Apple CEC power history. No display, input, AUX or CEC APIs.

This file is run from stdin on the developer's target. Filter on that Mac,
before crossing the network. Never print an original log message or error.
"""
from datetime import datetime
import json
import re
import subprocess
import sys


# Match direction, sender, receiver and exact opcode independently. In
# particular, a playback device reporting Standby is not the TV's status.
FRAME = re.compile(
    r"(TX|RX): (TV|Playback Device [1-3]) -> (TV|Playback Device [1-3]|Broadcast): "
    r"<(Image View On|Text View On|Active Source|Standby|Report Power Status)>"
    r"(?: (.*))?"
)
STATE = {"On": "tvOn", "Standby": "tvStandby"}
COMMANDS = {"Image View On": "imageViewOn", "Text View On": "textViewOn",
            "Active Source": "activeSource", "Standby": "standbyRequest"}
PREDICATE = (
    'process == "corercd" AND (eventMessage BEGINSWITH "TX: Playback Device " OR '
    'eventMessage BEGINSWITH "RX: TV -> ") AND ('
    'eventMessage CONTAINS "<Image View On>" OR eventMessage CONTAINS "<Text View On>" OR '
    'eventMessage CONTAINS "<Active Source>" OR eventMessage CONTAINS "<Standby>" OR '
    'eventMessage CONTAINS "<Report Power Status>")'
)


def classify(message):
    match = FRAME.fullmatch(message.strip())
    if not match:
        return "unclassified"
    direction, sender, receiver, op, payload = match.groups()
    if direction == "RX":
        if sender != "TV" or receiver == "TV" or op != "Report Power Status":
            return None
        return STATE.get(payload, "tvOther")
    if sender == "TV" or receiver not in ("TV", "Broadcast") or op == "Report Power Status":
        return None
    return COMMANDS.get(op, "unclassified")


def read_events(start, end):
    args = ["/usr/bin/log", "show", "--start", start.isoformat(sep=" "),
            "--end", end.isoformat(sep=" "), "--style", "ndjson", "--info", "--debug",
            "--predicate", PREDICATE]
    events = []
    with subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, env={"PATH": "/usr/bin:/bin"}) as proc:
        try:
            for line in proc.stdout:
                row = json.loads(line)
                if "eventMessage" not in row:
                    continue
                kind = classify(row["eventMessage"])
                if kind is None:
                    continue
                stamp = row["timestamp"]
                if not re.fullmatch(r"\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3,9}[+-]\d{4}", stamp):
                    raise ValueError()
                local = datetime.strptime(stamp[:23], "%Y-%m-%d %H:%M:%S.%f")
                if start <= local < end:
                    events.append([local.isoformat(timespec="milliseconds"), kind])
                if len(events) > 4096:
                    raise OverflowError()
        except Exception:
            proc.terminate()
            raise
        if proc.wait() != 0:
            raise RuntimeError()
    return events


if __name__ == "__main__":
    try:
        begin, finish = (datetime.strptime(arg, "%Y-%m-%dT%H:%M:%S") for arg in sys.argv[1:])
        if not begin < finish or finish > datetime.now():
            sys.exit(64)
        print(json.dumps(read_events(begin, finish), separators=(",", ":")))
    except OverflowError:
        sys.exit(65)
    except Exception:
        sys.exit(66)
