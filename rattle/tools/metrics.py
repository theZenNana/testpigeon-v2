#!/usr/bin/env python3
"""Run telemetry: one JSON row per run in `metrics/runs.jsonl`.

Called by `tools/b`, `gate.sh`, `mutate.sh`, or directly by a person.

  metrics.py preflight     --project P --slice S
  metrics.py record        --project P --slice S --kind K --exit-code N
                           (--start EPOCH --end EPOCH | --duration-s N)
                           [--target T] [--fn F] [--commit C] [--kit V] [--cache cold|warm|hit|miss]
                           [--log FILE] [--error-line TEXT] [--failure-class X] [--killed] [--infra-error]
  metrics.py check-stuck   --project P [--slice S] [--threshold 3]
  metrics.py import-legacy --project P --from FILE [--kit V]
                           [--default-slice S --window START END]

Where it writes: `--metrics-dir D` is the directory that holds `runs.jsonl`. Without it:
`<root>/<project>/metrics/`, where the root is `$UNICORN_METRICS_DIR`, then `$XDG_STATE_HOME/unicorn-metrics`,
then `$HOME/.local/state/unicorn-metrics`.
`--project`, `--slice`, `--kit` and `--commit` can also come from UNICORN_PROJECT, UNICORN_SLICE, UNICORN_KIT
and UNICORN_COMMIT. The slice has no default: without one, the command refuses with exit code 2.
Without `--kit`, the version is read next to `tools/`, then in the current directory, then in `rattle/`: from
`VERSION`, then `unicorn.lock` (`kitVersion`), then `unicorn.config.json` (`kit`).
`error_line` is the first line of a failed run that says what went wrong, from `--error-line` or from `--log`: without
ANSI codes and home directories, 200 characters at most. It is `null` for a run that passed and for a killed mutant.
"""

import argparse
import datetime
import json
import os
import re
import subprocess
import sys

FAILURE_CLASSES = ("none", "proof", "limit", "test", "source", "bazel", "killed", "infra_error")
MUTATION_KINDS = ("mutate", "mutation")
CACHE = ("cold", "warm", "hit", "miss")
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._+-]*")
# A timeout, a digest mismatch or a bwrap error means an invalid run, not a killed mutant.
INFRA = re.compile(r"bwrap: |ETIMEDOUT|timed out|digest mismatch|No space left on device", re.I)
STUCK_AT = 3
ERROR_LINE_MAX = 200
STRONG_SIGNAL = re.compile(r"has goals|ERROR:|error\[|\berror:|AssertionError|ResourceLimit|step limit|INFRA_ERROR|\bFAILED\b|\bFAIL\b|panicked")
WEAK_SIGNAL = re.compile(r"refused|cannot|missing|expected type|bwrap:")
# Colours and cursor moves, then window titles, then any other escape.
ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)?|\x1b.")
CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f]")


def die(message: str) -> "None":
    print(f"metrics: {message}", file=sys.stderr)
    sys.exit(2)


def name(value: "str | None", what: str) -> str:
    """The project name becomes part of a path, so it cannot contain `/` or `..`."""
    if not value or not value.strip():
        die(f"missing --{what} (or UNICORN_{what.upper()}). There is no default.")
    if not NAME.fullmatch(value):
        die(f"--{what} invalid: {value!r}")
    return value


def runs_file(args) -> str:
    if args.metrics_dir:
        folder = args.metrics_dir
    else:
        state = os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state")
        root = os.environ.get("UNICORN_METRICS_DIR") or os.path.join(state, "unicorn-metrics")
        folder = os.path.join(root, args.project, "metrics")
    return os.path.join(folder, "runs.jsonl")


def read_rows(path: str) -> list:
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as file:
        return [json.loads(line) for line in file if line.strip()]


def append(path: str, rows: list) -> None:
    """A single write() with O_APPEND: mutations run in parallel and write to the same file."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    data = "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows).encode()
    descriptor = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    try:
        os.write(descriptor, data)
    finally:
        os.close(descriptor)


def classify(kind: str, exit_code: int, text: str, forced: "str | None", killed: bool, infra: bool) -> str:
    """The failure class. A mutant killed by the proof is `killed`, never `proof`."""
    mutation = kind in MUTATION_KINDS
    if killed and not mutation:
        die(f"--killed only applies to --kind {' or '.join(MUTATION_KINDS)}")
    if killed and (infra or forced not in (None, "killed")):
        die("--killed cannot be combined with --infra-error or another --failure-class")
    if infra or forced == "infra_error":
        return "infra_error"
    if killed or forced == "killed":
        if not mutation:
            die("failure_class=killed only applies to mutation runs")
        return "killed"
    if forced:
        found = forced
    elif exit_code == 0:
        found = "none"
    elif mutation and INFRA.search(text):
        found = "infra_error"
    elif "has goals that" in text:
        found = "proof"
    elif "ResourceLimit" in text or "step limit" in text:
        found = "limit"
    elif exit_code == 3:
        found = "test"
    else:
        found = "source" if "\nerror" in text else "bazel"
    return "killed" if mutation and found == "proof" else found


def without_home(line: str) -> str:
    """No personal path reaches the journal: not this home, by its name or by its real path, and not that of another user."""
    home = os.path.expanduser("~").rstrip("/")
    for path in (home, os.path.realpath(home)) if home else ():
        line = re.sub(re.escape(path) + r"(?![A-Za-z0-9_-])", "~", line)
    return re.sub(r"/(?:home|Users)/[^/\s:'\"]+", "~", line)


def first_error(text: str) -> "str | None":
    lines = [line for line in (CONTROL.sub(" ", raw).strip() for raw in ANSI.sub("", text).splitlines()) if line]
    found = next((line for line in lines if STRONG_SIGNAL.search(line)), None)
    if found is None:
        found = next((line for line in lines if not line.startswith("INFO:") and WEAK_SIGNAL.search(line)), None)
    if found is None:
        found = lines[0] if lines else None
    # The paths go before the cut, which could leave a part of one.
    return without_home(found)[:ERROR_LINE_MAX] if found else None


def stuck(rows: list, threshold: int) -> dict:
    """Each (slice, fn) with at least `threshold` consecutive `proof` failures. Without `fn`, the key is the target."""
    streak: dict = {}
    for row in rows:
        key = (row.get("slice"), row.get("fn") or row.get("target"))
        if key[1] and row.get("kind") not in MUTATION_KINDS:
            streak[key] = streak.get(key, 0) + 1 if row.get("failure_class") == "proof" else 0
    return {key: count for key, count in streak.items() if count >= threshold}


def warn_stuck(found: dict) -> None:
    for (part, goal), count in sorted(found.items(), key=str):
        print(f"metrics: STUCK slice={part} fn={goal} consecutive_proof_failures={count}. "
              "Stop and change the proof approach.", file=sys.stderr)


def head_commit() -> "str | None":
    try:
        out = subprocess.run(["git", "rev-parse", "--short=12", "HEAD"], capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return None
    return out.stdout.strip() or None if out.returncode == 0 else None


def kit_version() -> "str | None":
    """The kit has VERSION. A project synced from it has unicorn.lock and unicorn.config.json instead."""
    for folder in (os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."), ".", "rattle"):
        for file_name, field in (("VERSION", None), ("unicorn.lock", "kitVersion"), ("unicorn.config.json", "kit")):
            try:
                with open(os.path.join(folder, file_name), encoding="utf-8") as file:
                    found = file.read() if field is None else json.load(file).get(field)
            except (OSError, ValueError, AttributeError):
                continue
            if isinstance(found, str) and found.strip():
                return found.strip()
    return None


def iso(epoch: float) -> str:
    return datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc).isoformat(timespec="seconds")


def record(args) -> int:
    if args.start is not None and args.end is not None:
        start, duration = args.start, args.end - args.start
    elif args.duration_s is not None:
        start, duration = datetime.datetime.now(datetime.timezone.utc).timestamp() - args.duration_s, args.duration_s
    else:
        die("pass --start and --end, or --duration-s")
    if duration < 0:
        die("negative duration")
    text = ""
    if args.log:
        with open(args.log, errors="replace") as file:
            text = file.read()
    failure = classify(args.kind, args.exit_code, text, args.failure_class, args.killed, args.infra_error)
    row = {
        "ts": iso(start),
        "kit": args.kit or kit_version(),
        "project": args.project,
        "slice": args.slice,
        "commit": args.commit or head_commit(),
        "kind": args.kind,
        "target": args.target,
        "fn": args.fn,
        "duration_s": round(duration, 3),
        "exit_code": args.exit_code,
        "failure_class": failure,
        "cache": args.cache,
        "error_line": None if args.exit_code == 0 or failure == "killed" else first_error(args.error_line or text),
    }
    path = runs_file(args)
    append(path, [row])
    if row["failure_class"] == "proof":
        key = (row["slice"], row["fn"] or row["target"])
        warn_stuck({k: v for k, v in stuck(read_rows(path), args.threshold).items() if k == key})
    return 0


def check_stuck(args) -> int:
    rows = [row for row in read_rows(runs_file(args)) if not args.slice or row.get("slice") == args.slice]
    found = stuck(rows, args.threshold)
    warn_stuck(found)
    for (part, goal), count in sorted(found.items(), key=str):
        print(json.dumps({"slice": part, "fn": goal, "consecutive_proof_failures": count}, ensure_ascii=False))
    return 1 if found else 0


def import_legacy(args) -> int:
    """Convert an old `runs.jsonl` to the current schema without inventing anything.

    Fields that did not exist stay `null`. Mutants recorded as `proof` become `killed`. With `--default-slice S
    --window START END`, a row labelled S outside the window becomes `legacy-unlabelled`: there, S was only the
    old tool's default value, not a statement about the slice.
    """
    window = [datetime.datetime.fromisoformat(value) for value in args.window or []]
    out = []
    for row in read_rows(args.source):
        part = row.get("slice") or "legacy-unlabelled"
        if args.default_slice and part == args.default_slice and window:
            if not window[0] <= datetime.datetime.fromisoformat(row["ts"]) <= window[1]:
                part = "legacy-unlabelled"
        failure = row.get("failure_class")
        if row.get("kind") in MUTATION_KINDS and failure == "proof":
            failure = "killed"
        raw_err = row.get("error_line")
        clean_err = None if row.get("exit_code") == 0 or failure == "killed" or not isinstance(raw_err, str) else first_error(raw_err)
        out.append({
            "ts": row["ts"], "kit": args.kit, "project": args.project, "slice": part, "commit": row.get("commit"),
            "kind": row.get("kind"), "target": row.get("target") or None, "fn": row.get("fn"),
            "duration_s": row.get("duration_s"), "exit_code": row.get("exit_code"), "failure_class": failure,
            "cache": row.get("cache"), "error_line": clean_err,
        })
    path = runs_file(args)
    if os.path.exists(path) and os.path.getsize(path):
        die(f"{path} already has rows. The import runs once, into an empty file.")
    append(path, out)
    print(f"metrics: imported {len(out)} rows into {path}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)

    def command(label: str, needs_slice: bool):
        sub = commands.add_parser(label)
        sub.add_argument("--project", default=os.environ.get("UNICORN_PROJECT"))
        sub.add_argument("--metrics-dir")
        if needs_slice:
            sub.add_argument("--slice", default=os.environ.get("UNICORN_SLICE"))
        return sub

    command("preflight", True)

    sub = command("record", True)
    sub.add_argument("--kind", required=True)
    sub.add_argument("--exit-code", type=int, required=True)
    sub.add_argument("--start", type=float)
    sub.add_argument("--end", type=float)
    sub.add_argument("--duration-s", type=float)
    sub.add_argument("--target")
    sub.add_argument("--fn")
    sub.add_argument("--commit", default=os.environ.get("UNICORN_COMMIT"))
    sub.add_argument("--kit", default=os.environ.get("UNICORN_KIT"))
    sub.add_argument("--cache", choices=CACHE)
    sub.add_argument("--log")
    sub.add_argument("--error-line")
    sub.add_argument("--failure-class", choices=FAILURE_CLASSES)
    sub.add_argument("--killed", action="store_true")
    sub.add_argument("--infra-error", action="store_true")
    sub.add_argument("--threshold", type=int, default=STUCK_AT)

    sub = command("check-stuck", False)
    sub.add_argument("--slice")
    sub.add_argument("--threshold", type=int, default=STUCK_AT)

    sub = command("import-legacy", False)
    sub.add_argument("--from", dest="source", required=True)
    sub.add_argument("--kit")
    sub.add_argument("--default-slice")
    sub.add_argument("--window", nargs=2, metavar=("START", "END"))

    args = parser.parse_args()
    args.project = name(args.project, "project")
    if args.command in ("preflight", "record"):
        args.slice = name(args.slice, "slice")
    if args.command == "preflight":
        return 0
    return {"record": record, "check-stuck": check_stuck, "import-legacy": import_legacy}[args.command](args)


if __name__ == "__main__":
    sys.exit(main())
