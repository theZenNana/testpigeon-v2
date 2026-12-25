"""Un rând JSON pentru o rulare Bazel. Îl cheamă doar `rattle/tools/b`."""

import datetime
import json
import sys

log, start, end, code, part, kind, target = sys.argv[1:]


def failure() -> str:
    if code == "0":
        return "none"
    with open(log, errors="replace") as file:
        text = file.read()
    if "has goals that" in text:
        return "proof"
    if "ResourceLimit" in text or "step limit" in text:
        return "limit"
    if code == "3":
        return "test"
    return "source" if "\nerror" in text else "bazel"


print(json.dumps({
    "ts": datetime.datetime.fromtimestamp(float(start), datetime.timezone.utc).isoformat(timespec="seconds"),
    "slice": part,
    "kind": kind,
    "target": target,
    "duration_s": round(float(end) - float(start), 3),
    "exit_code": int(code),
    "failure_class": failure(),
}))
