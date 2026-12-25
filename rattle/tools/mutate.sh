#!/usr/bin/env bash
# Every mutation must be killed by whoever its header names:
#   *.diff       breaks one file in src/; the proof of the crate fails with `# expect: <regex>`
#   *.pair.diff  breaks specs/ and src/ the same way; the proof passes, and the oracle of the domain fails on the
#                binary with `# expect-oracle: <regex with AssertionError>`
# The workers w0..w3 each mutate their own CoW copy of the sources, never the working tree. Each has its own Bazel
# server, kept warm between runs; the disk cache is shared. The pairs go first in the queue, because they take longest.
# Usage: [UNICORN_SLICE=<slice>] tools/mutate.sh [--changed]
#   --changed               only the domains changed since main (or HEAD~1). For development: does not write the registry
#   UNICORN_MUTATE_WORKERS  how many workers, by default 4
#   UNICORN_MUTATE_BASE     the base for --changed
#   UNICORN_CANDIDATE_SHA   the binary that the clean sources must give, set by gate.sh
# Exits with 0 when all were killed, with 1 when one survived or failed for another reason, and with 2 on an invalid
# run: a timeout, bwrap, a wrong digest or any other infrastructure error kills no mutation, also when the output of
# the oracle has an AssertionError next to it.
# At the end it writes core/mutations.tsv, with `# sources <sha> binary <sha>` on the first line.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
source tools/env.sh
unicorn_check_slice

changed=''
case ${1:-} in
'') ;;
--changed) changed=1 ;;
*) fail "unknown argument: $1" ;;
esac
[ $# -le 1 ] || fail "unknown argument: $2"
WORKERS=${UNICORN_MUTATE_WORKERS:-4}
[[ $WORKERS =~ ^[1-9][0-9]?$ ]] || fail "UNICORN_MUTATE_WORKERS is not a number between 1 and 99: $WORKERS"
git rev-parse --git-dir >/dev/null 2>&1 || fail "the mutations need a git repository: the list of sources comes from it"
pool=$UNICORN_CACHE/mutate

header() { sed -n "s/^#[[:space:]]*$1:[[:space:]]*//p" "$2" | head -n 1; }
note() { echo "mutate: $*" >&2; }

roots=(core rules)
[[ $UNICORN_WIRE_PATH == rules/* ]] || roots+=("$UNICORN_WIRE_PATH")
mapfile -t diffs < <(find "${roots[@]}" -path '*/tests/mutations/*.diff' -type f 2>/dev/null | LC_ALL=C sort)
[ ${#diffs[@]} -gt 0 ] || fail "no mutations found"

if [ -n "$changed" ]; then
    base=${UNICORN_MUTATE_BASE:-}
    if [ -z "$base" ]; then
        base=$(git merge-base HEAD main 2>/dev/null) || base=''
        # On main itself the base is the commit before.
        [ -n "$base" ] && [ "$base" != "$(git rev-parse HEAD)" ] || base=HEAD~1
    fi
    git rev-parse --verify -q "$base^{commit}" >/dev/null || fail "the base $base does not exist"
    mapfile -t touched < <({ git diff --name-only --relative "$base" -- . && git ls-files --others --exclude-standard; } | LC_ALL=C sort -u)
    wanted=()
    for path in "${touched[@]}"; do
        case $path in
        # The core and the codec are part of every domain.
        core/* | "$UNICORN_WIRE_PATH"/*) wanted=("${diffs[@]}") && break ;;
        rules/*/*) for diff in "${diffs[@]}"; do [[ $diff != "${path%"${path#rules/*/}"}"* ]] || wanted+=("$diff"); done ;;
        esac
    done
    [ ${#wanted[@]} -gt 0 ] || { echo "mutate: no domain changed since $base, nothing to run"; exit 0; }
    mapfile -t diffs < <(printf '%s\n' "${wanted[@]}" | LC_ALL=C sort -u)
fi
# The pairs first.
mapfile -t queue < <(printf '%s\n' "${diffs[@]}" | grep '\.pair\.diff$' || true; printf '%s\n' "${diffs[@]}" | grep -v '\.pair\.diff$' || true)
[ "$WORKERS" -le ${#queue[@]} ] || WORKERS=${#queue[@]}

# Two runs do not share the workers: the second one waits here.
mkdir -p "$pool"
exec 8>"$pool/lock"
if ! flock -n 8; then
    note "another run holds the workers in $pool, waiting"
    flock 8
fi

work=$(mktemp -d)
# The workers still running. Each leads a process group, which also holds tools/b and its Bazel client.
pids=()
signal() { # <signal>: true while a group still exists
    local pid left=1
    for pid in "${pids[@]}"; do if kill "-$1" -- "-$pid" 2>/dev/null; then left=0; fi; done
    return $left
}
cleanup() {
    # A second Ctrl+C does not leave the rest running.
    trap '' INT TERM
    signal TERM || true
    # A Bazel client first cancels its build on the server.
    for ((tries = 0; tries < 50; tries++)); do signal 0 || break; sleep 0.1; done
    signal KILL || true
    wait
    # The copies may be left with a mutation applied. The server and the output base stay, for the next run.
    rm -rf "$pool"/w*/tree "$work" core/.mutations.tsv.*
}
trap cleanup EXIT
trap 'exit 130' INT TERM

sources=$(unicorn_sources_digest)
# What git tracks or would track, so no build outputs, history or secrets in the copies.
git ls-files -z --cached --others --exclude-standard | while IFS= read -r -d '' path; do
    # Deleted here, but not committed yet.
    if [ -e "$path" ]; then printf '%s\0' "$path"; fi
done >"$work/files"

# tools/b from the copy of the worker, with its own server. The server does not inherit the lock of the workers,
# otherwise it would hold it even after a forced stop. The telemetry row is written by the mutation, not by each of
# its builds.
worker_bazel() ( # <worker> <tools/b arguments>
    cd "$pool/w$1/tree"
    exec 8>&-
    UNICORN_BAZEL_ROOT=$pool/w$1/bazel UNICORN_BAZEL_JOBS=2 UNICORN_NO_METRICS=1 UNICORN_KIND=mutate \
        exec tools/b --max_idle_secs=60 "${@:2}"
)

# The copy is rebuilt from the working tree, then it must give the clean binary.
sync_worker() { # <worker>
    local home=$pool/w$1 out=$work/warm$1
    set +m
    rm -rf "$home/tree"
    mkdir -p "$home/tree"
    xargs -0 -a "$work/files" cp -a --reflink=auto --parents -t "$home/tree" || return 2
    worker_bazel "$1" build "//core:$UNICORN_BINARY" >"$out" 2>&1 ||
        { tail -n 30 "$out" >&2; note "w$1: the clean sources are not proved"; return 1; }
    sha "$home/tree/$UNICORN_CORE" >"$work/clean$1" || return 2
}

# Each PID by its number: a bare `wait` returns 0 even when a worker failed. Returns the worst code.
wait_each() { # <stage>
    local worst=0 code at
    for at in "${!pids[@]}"; do
        code=0
        wait "${pids[at]}" || code=$?
        [ "$code" -eq 0 ] || note "$1: worker w$at exited with $code"
        # A worker stopped by a signal judged nothing: an invalid run too.
        [ "$code" -le 1 ] || code=2
        [ "$code" -le "$worst" ] || worst=$code
    done
    pids=()
    return "$worst"
}

# The next mutation in the queue, in $item. The index is read and written under a lock, so two workers never take the
# same one.
take() {
    local at fd
    exec {fd}>"$work/queue.lock"
    flock "$fd"
    at=$(<"$work/next")
    echo $((at + 1)) >"$work/next"
    exec {fd}>&-
    [ "$at" -lt ${#queue[@]} ] || return 1
    item=${queue[at]}
}

# Failures that say nothing about the mutation. A header that matches one of them would count it as a kill, so it
# does not name what must fail: the empty line, a broken build, another check, a timer or the sandbox.
proof_probes=('' 'compile failure unrelated to the proof' 'error: could not compile' 'ERROR: /x/BUILD.bazel:1:1: syntax error'
    'ERROR: build failed' 'AssertionError' 'AssertionError: unrelated_check')
oracle_probes=('' 'AssertionError' 'AssertionError: unrelated_check' 'AssertionError [ERR_ASSERTION]: unrelated_check'
    'test timed out after 20ms' 'bwrap: failed')

# Structurally closed header validation: no grouping, optionality, character classes or escapes other than `\.`
# (`() ? {} [] \`) and no `*` outside `.*`, so no literal proof or check name can be made optional. Every `|`-separated
# branch must require a concrete proof failure token (`proof`) or `AssertionError.*: <check>` (`oracle`), and must not
# match any probe.
named() { # <proof|oracle> <regex> <probe>...
    local kind=$1 pattern=$2 plain alt alts probe code
    [[ -n $pattern && $pattern != '|'* && $pattern != *'|' && $pattern != *'||'* ]] || return 1
    # An escaped dot is one literal character, so a `*` after it is as wrong as after a letter.
    plain=${pattern//'\.'/_}
    [[ $plain != *'('* && $plain != *')'* && $plain != *'?'* && $plain != *'{'* && $plain != *'}'* && \
        $plain != *'['* && $plain != *']'* && $plain != *'\'* ]] || return 1
    if [[ $plain =~ (^|[^.])\* ]]; then return 1; fi
    for probe in "${@:3}"; do
        code=0
        grep -qE -- "$pattern" <<<"$probe" || code=$?
        # 0 is a match, and 2 is not a regex at all.
        [ "$code" -eq 1 ] || return 1
    done
    IFS='|' read -ra alts <<<"$pattern"
    for alt in "${alts[@]}"; do
        alt=$(printf '%s' "$alt" | sed -E 's/^[[:space:]]+|[[:space:]]+$//g')
        [ -n "$alt" ] || return 1
        case $alt in '.*' | '.+' | '^.*$' | '^.+$') return 1 ;; esac
        plain=${alt//'\.'/.}
        [[ ! $plain =~ ^[A-Za-z0-9_.-]+$ ]] || [ -z "$(find "${roots[@]}" \( -name "$plain" -o -name "$plain.*" \) -print -quit 2>/dev/null)" ] || return 1
        if [ "$kind" = oracle ]; then
            [[ $alt =~ AssertionError.*:[[:space:]]+[A-Za-z0-9_-]{2,} ]] || return 1
        else
            [[ $alt =~ ([A-Za-z0-9_-]{3,}.*has[[:space:]]+goals|(^|[^A-Za-z0-9_])(its_claim|may_panic|CleanEof|BadFrame)([^A-Za-z0-9_]|$)|expected[[:space:]]+type.*◌≡◌) ]] || return 1
        fi
    done
}

# Records the mutation as killed only when the output names what had to fail; otherwise it failed for another reason.
killed() { # <diff> <killer> <regex> <output>
    local line
    line=$(grep -m1 -E -- "$3" "$4") || { tail -n 30 "$4" >&2; note "[$1] failed for another reason, without /$3/"; return 1; }
    echo "mutate: [$1] killed by $2, w$worker: ${line:0:120}"
    mkdir -p "$work/results/$(dirname "$1")" || return 2
    # The key is the full relative path: two domains may have a mutation with the same file name.
    printf '%s\t%s\t%s\t%s\n' "$1" "$(sha "$1")" "$2" "$3" >"$work/results/$1.row" || return 2
    unicorn_metrics mutate 0 "$started" "$(date +%s.%N)" --target "$1" --killed
}

unpatch() { # <diff>
    patch -R -s -F0 --no-backup-if-mismatch -p1 -d "$pool/w$worker/tree" <"$1" >&2 || { note "[$1] can no longer be removed from the copy"; return 2; }
}

# What a failed sandbox, process, timer or file leaves in the output of the oracle. tools/oracle.sh has the same list.
infra_signs='INFRA_ERROR|InfraError|bwrap:|timed out|ETIMEDOUT|SIGKILL|SIGTERM|SIGABRT|SIGSEGV|EACCES|ENOENT|ENOMEM|spawnSync .* E|process exited with code [^01]|exited with code [2-9]|exited with code [0-9]{2,}|uncaughtException|ERR_WORKER'

# A failed build exits Bazel with 1. Any other non-zero code belongs to the infrastructure, not to the mutation.
invalid() { # <diff> <code> <output> <who>
    tail -n 30 "$3" >&2
    note "[$1] INFRA_ERROR: $4 exited with $2. Invalid run, the mutation does not count as killed"
    return 2
}

# One mutation: applied on the copy, judged, then removed. 0 killed, 1 not killed the way its header says, 2 invalid run.
mutate_one() { # <diff>
    local diff=$1 tree=$pool/w$worker/tree out=$work/out/$1.out pattern file files dir target elf mutant code=0
    mkdir -p "$(dirname "$out")" "$work/elf" || return 2
    mapfile -t files < <(sed -nE 's|^\+\+\+ b/([^[:space:]]+).*|\1|p' "$diff")
    [ ${#files[@]} -gt 0 ] || { note "[$diff] touches no file"; return 1; }
    for file in "${files[@]}"; do
        [[ $file =~ ^[A-Za-z0-9_][A-Za-z0-9._/-]*$ && $file != *..* ]] || { note "[$diff] path not allowed: $file"; return 1; }
    done
    if [[ $diff == *.pair.diff ]]; then
        pattern=$(header expect-oracle "$diff")
        named oracle "$pattern" "${oracle_probes[@]}" || { note "[$diff] # expect-oracle: is missing, does not require AssertionError and a check name, or uses disallowed optional/group regex syntax"; return 1; }
    else
        pattern=$(header expect "$diff")
        named proof "$pattern" "${proof_probes[@]}" || { note "[$diff] # expect: is missing, does not name a concrete proof failure, or uses disallowed optional/group regex syntax"; return 1; }
    fi
    patch --dry-run -s -F0 -p1 -d "$tree" <"$diff" >/dev/null 2>&1 || { note "[$diff] no longer applies"; return 1; }
    patch -s -F0 --no-backup-if-mismatch -p1 -d "$tree" <"$diff" >&2 || return 2

    if [[ $diff == *.pair.diff ]]; then
        worker_bazel "$worker" build "//core:$UNICORN_BINARY" >"$out" 2>&1 || code=$?
        elf=$work/elf/w$worker.elf
        [ "$code" -ne 0 ] || install -m 0555 "$tree/$UNICORN_CORE" "$elf" || code=2
        # Before the oracle: it may not read mutated sources.
        unpatch "$diff" || return 2
        case $code in
        0) ;;
        1) tail -n 30 "$out" >&2; note "[$diff] the pair is not proved, so it does not reach the oracle"; return 1 ;;
        *) invalid "$diff" "$code" "$out" Bazel; return 2 ;;
        esac
        mutant=$(sha "$elf") || return 2
        [ "$mutant" != "$clean" ] || { note "[$diff] gives the same binary as the clean sources"; return 1; }
        # The targeted oracle: only the vectors of the mutation's domain, from the working tree, on the mutant binary.
        tools/oracle.sh --domain "${diff%%/tests/mutations/*}" --bin "$elf" --digest "$mutant" >"$out" 2>&1 8>&- || code=$?
        rm -f "$elf"
        case $code in
        0) note "[$diff] survived the oracle"; return 1 ;;
        1)
            # The oracle already exits with 2 for these. Read again here, so its exit code alone never kills a mutant.
            if grep -qE -- "$infra_signs" "$out"; then
                invalid "$diff" 1 "$out" "the oracle, with a sign of failed infrastructure in its output,"
            else
                killed "$diff" oracle "$pattern" "$out"
            fi
            ;;
        *) invalid "$diff" "$code" "$out" "the oracle" ;;
        esac
    else
        dir=$(dirname "${files[0]}")
        while [ "$dir" != . ] && [ ! -f "$dir/BUILD.bazel" ]; do dir=$(dirname "$dir"); done
        [ "$dir" != . ] || { unpatch "$diff"; note "[$diff] ${files[0]} is not in a crate"; return 1; }
        target=$(unicorn_crate_target "$dir") || { unpatch "$diff"; return 1; }
        worker_bazel "$worker" build "$target" >"$out" 2>&1 || code=$?
        unpatch "$diff" || return 2
        case $code in
        0) note "[$diff] survived the proof of $target"; return 1 ;;
        1) killed "$diff" proof "$pattern" "$out" ;;
        *) invalid "$diff" "$code" "$out" Bazel ;;
        esac
    fi
}

run_worker() {
    local item code
    set +m
    while take; do
        # The others stop at their next mutation after one has failed.
        [ ! -e "$work/stop" ] || return 0
        started=$(date +%s.%N) code=0
        mutate_one "$item" || code=$?
        [ "$code" -ne 0 ] || continue
        touch "$work/stop"
        if [ "$code" -eq 1 ]; then
            unicorn_metrics mutate 1 "$started" "$(date +%s.%N)" --target "$item" --failure-class test
        else
            unicorn_metrics mutate "$code" "$started" "$(date +%s.%N)" --target "$item" --infra-error
        fi
        return "$code"
    done
}

# Job control gives each worker its own process group. A signal from the terminal reaches only this shell, which
# passes it on.
start_workers() { # <function>
    set -m
    for ((worker = 0; worker < WORKERS; worker++)); do
        "$1" "$worker" </dev/null &
        pids+=($!)
    done
    set +m
}

start_workers sync_worker
code=0
wait_each "warm-up" || code=$?
[ "$code" -eq 0 ] || { note "FAILED, a worker does not start"; exit "$code"; }
[ "$(cat "$work"/clean* | sort -u | wc -l)" -eq 1 ] || fail "the workers built different clean binaries"
clean=$(<"$work/clean0")
[ "$clean" = "${UNICORN_CANDIDATE_SHA:-$clean}" ] || fail "the clean sources give $clean, not the gate's candidate $UNICORN_CANDIDATE_SHA"

echo 0 >"$work/next"
start_workers run_worker
wait_each "mutations" || code=$?
case $code in
0) ;;
1) note "FAILED, a mutation was not killed the way its header says"; exit 1 ;;
*) note "INVALID RUN (INFRA_ERROR): the result says nothing about the mutations"; exit 2 ;;
esac

# Exactly the mutations found, each on its full path.
printf '%s\n' "${queue[@]}" | LC_ALL=C sort >"$work/expected"
(cd "$work" && mkdir -p results && cd results && find . -name '*.row' -type f -printf '%P\n') | sed 's|\.row$||' | LC_ALL=C sort >"$work/got"
diff "$work/expected" "$work/got" >&2 || fail "the results are not exactly the mutations found (< found, > judged)"
while IFS=$'\t' read -r path digest _; do
    [ "$(sha "$path")" = "$digest" ] || fail "$path changed while the mutations ran"
done < <(cd "$work/results" && xargs -d '\n' -I{} cat "{}.row" <"$work/expected")
[ "$(unicorn_sources_digest)" = "$sources" ] || fail "the sources changed while the mutations ran"

if [ -n "$changed" ]; then
    echo "mutate: ${#queue[@]} mutations from the changed domains were killed. The registry core/mutations.tsv was not written: only the full run writes it"
    exit 0
fi
[ ! -L core/mutations.tsv ] || fail "core/mutations.tsv is a symlink"
next=$(mktemp core/.mutations.tsv.XXXXXX)
{
    printf '# sources %s binary %s\n' "$sources" "$clean"
    printf '# path\tsha256\tkiller\tpattern\n'
    (cd "$work/results" && xargs -d '\n' -I{} cat "{}.row" <"$work/expected")
} >"$next"
chmod 0644 "$next"
mv -fT "$next" core/mutations.tsv
echo "mutate: all ${#queue[@]} mutations were killed on the candidate ${clean:0:12}"
