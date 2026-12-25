#!/usr/bin/env bash
# Every mutation must be killed by what its header names:
#   *.diff       breaks a file in src/; the crate's proof must fail with `# expect: <regex>`
#   *.pair.diff  breaks specs/ and src/ the same way; the proof passes and the oracle fails with `# expect-oracle: <regex>`
# Four workers, w0 to w3, each mutate their own copy of the repository, never the live files. Each has its own Bazel output
# base; the disk and repository caches are shared. Writes core/mutations.tsv (rule L12).
#   TP2_CANDIDATE_SHA  the binary the clean sources must give
#   TP2_BAZELRC        the only bazelrc to read, from gate.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
export TP2_KIND=mutate

WORKERS=4
candidate=.bazel/bin/core/tp2_core
fail() { echo "mutate: FAILED, $*" >&2; exit 1; }
sha() { sha256sum "$1" | cut -d' ' -f1; }
header() { sed -n "s/^#[[:space:]]*$1:[[:space:]]*//p" "$2" | head -n 1; }

# Kept between runs, because a new output base takes 10 s to set up. One run at a time: the next one waits for the lock.
pool=${TP2_CACHE_DIR:-$HOME/.cache}/testpigeon2-mutate
mkdir -p "$pool"
exec 8>"$pool/lock"
flock 8

work=$(mktemp -d)
# The workers still running. Each leads a process group of its own number, which also holds its tools/b and Bazel client.
pids=()
signal() { # <signal>: true while a group is left
    local pid left=1
    for pid in "${pids[@]}"; do if kill "-$1" -- "-$pid" 2>/dev/null; then left=0; fi; done
    return $left
}
cleanup() {
    # A second Ctrl+C must not leave the rest running.
    trap '' INT TERM
    signal TERM || true
    # A Bazel client first cancels its build on the server.
    for ((tries = 0; tries < 50; tries++)); do signal 0 || break; sleep 0.1; done
    signal KILL || true
    wait
    rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

mapfile -t diffs < <(find core rules -path '*/tests/mutations/*.diff' -type f | LC_ALL=C sort)
[ ${#diffs[@]} -gt 0 ] || fail "no mutations found"
# The pairs first: they take the longest.
mapfile -t queue < <(printf '%s\n' "${diffs[@]}" | grep '\.pair\.diff$' || true; printf '%s\n' "${diffs[@]}" | grep -v '\.pair\.diff$' || true)

# What Git tracks or would track, so no build output, history or secret gets into the copies.
top=$(git rev-parse --show-toplevel)
git -C "$top" ls-files -z --cached --others --exclude-standard | while IFS= read -r -d '' path; do
    # Deleted here, but not in a commit yet.
    if [ -e "$top/$path" ]; then printf '%s\0' "$path"; fi
done >"$work/files"

# In the worker's own rattle/ directory. The idle servers end by themselves after a minute.
bazel() {
    local startup=("--output_base=$pool/w$worker/base" --max_idle_secs=60)
    if [ -n "${TP2_BAZELRC:-}" ]; then
        startup+=(--nosystem_rc --nohome_rc --noworkspace_rc "--bazelrc=$TP2_BAZELRC")
    fi
    tools/b "${startup[@]}" build --run_validations --jobs=2 "$1" 8>&-
}

# Records the mutation if the output names what had to fail. Otherwise it failed for another reason.
killed() { # <diff> <killer> <pattern> <output>
    local line
    line=$(grep -m1 -E -- "$3" "$4") || { tail -n 30 "$4" >&2; fail "[$1] failed for another reason, without /$3/"; }
    echo "mutate: [${1%.diff}] killed by the $2, w$worker: ${line:0:140}"
    mkdir -p "$work/killed/$(dirname "$1")"
    printf '%s\t%s\t%s\t%s\n' "$1" "$(sha "$1")" "$2" "$3" >"$work/killed/$1"
}

mutate() { # <diff> <output>
    local diff=$1 out=$2 pattern files file crate target mutant code=0
    patch --dry-run -s -F0 -p1 <"$diff" >/dev/null || fail "[$diff] no longer applies"
    mapfile -t files < <(sed -nE 's|^\+\+\+ b/([^[:space:]]+).*|\1|p' "$diff")
    rm -rf "$out.saved"
    for file in "${files[@]}"; do
        mkdir -p "$out.saved/$(dirname "$file")"
        cp -p "$file" "$out.saved/$file"
    done
    patch -s -F0 --no-backup-if-mismatch -p1 <"$diff"
    if [[ $diff == *.pair.diff ]]; then
        pattern=$(header expect-oracle "$diff")
        [ -n "$pattern" ] || fail "[$diff] has no # expect-oracle:"
        bazel //core:tp2_core >"$out" 2>&1 || { tail -n 30 "$out" >&2; fail "[$diff] the pair is not proved, so it does not try the oracle"; }
        install -m 0555 "$candidate" "$out.elf"
    else
        pattern=$(header expect "$diff")
        [ -n "$pattern" ] || fail "[$diff] has no # expect:"
        crate=${files[0]%%/src/*}
        target=//$crate:$(sed -nE 's/^ *name = "([^"]+)",$/\1/p' "$crate/BUILD.bazel" | head -n 1)
        bazel "$target" >"$out" 2>&1 || code=$?
    fi
    # Before the oracle: it must not read the mutated sources.
    for file in "${files[@]}"; do cp -p "$out.saved/$file" "$file"; done
    if [[ $diff == *.pair.diff ]]; then
        mutant=$(sha "$out.elf")
        [ "$mutant" != "$clean" ] || fail "[$diff] gives the same binary"
        if tools/oracle.sh "$out.elf" "$mutant" >"$out" 2>&1 8>&-; then fail "[$diff] escaped the oracle"; fi
        rm -f "$out.elf"
        killed "$diff" oracle "$pattern" "$out"
    else
        [ "$code" -ne 0 ] || fail "[$diff] escaped the proof of $target"
        killed "$diff" proof "$pattern" "$out"
    fi
}

run_worker() {
    local home=$pool/w$worker clean at out
    set +m
    # The others stop at their next mutation once one has failed.
    trap '[ $? -eq 0 ] || touch "$work/failed"' EXIT
    rm -rf "$home/tree"
    mkdir -p "$home/tree"
    (cd "$top" && xargs -0 cp -a --reflink=auto --parents -t "$home/tree") <"$work/files"
    # -T: node_modules may itself be a link, and a plain ln would then write into the real one.
    ln -sfnT "$top/node_modules" "$home/tree/node_modules"
    if [ -f tools/user.bazelrc ]; then cp tools/user.bazelrc "$home/tree/rattle/tools/"; fi
    cd "$home/tree/rattle"

    out=$work/w$worker
    bazel //core:tp2_core >"$out" 2>&1 || { tail -n 30 "$out" >&2; fail "the clean sources are not proved"; }
    clean=$(sha "$candidate")
    echo "$clean" >"$work/clean.w$worker"
    [ "$clean" = "${TP2_CANDIDATE_SHA:-$clean}" ] || fail "w$worker built $clean, not the gate's candidate"
    for at in "${!queue[@]}"; do
        [ ! -e "$work/failed" ] || return 1
        # mkdir succeeds for one worker only.
        mkdir "$work/taken.$at" 2>/dev/null || continue
        mutate "${queue[at]}" "$out"
    done
}

# Job control gives each worker its own process group. A signal from the terminal reaches only this script, which passes it on.
set -m
for ((worker = 0; worker < WORKERS; worker++)); do
    run_worker </dev/null &
    pids+=($!)
done
set +m
# Each by its own number, since a bare `wait` returns 0 even when a worker failed, and all of them before the verdict.
code=0 failed=()
for at in "${!pids[@]}"; do
    rc=0
    wait "${pids[at]}" || rc=$?
    [ "$rc" -eq 0 ] || { failed+=("w$at ($rc)"); [ "$code" -ne 0 ] || code=$rc; }
done
[ "$code" -eq 0 ] || { echo "mutate: FAILED, workers ${failed[*]}" >&2; exit "$code"; }
pids=()

[ "$(cat "$work"/clean.w* | sort -u | wc -l)" -eq 1 ] || fail "the workers built different clean binaries"
# Exactly the mutations found, each by its whole path: two domains may use the same file name.
(cd "$work/killed" && find . -type f -printf '%P\n') | LC_ALL=C sort >"$work/results"
printf '%s\n' "${diffs[@]}" | diff - "$work/results" >&2 || fail "the killed mutations are not the ones found"
next=$(mktemp core/mutations.tsv.XXXXXX)
{ printf '# path\tsha256\tkiller\tpattern\n'; (cd "$work/killed" && xargs -d '\n' cat) <"$work/results" | LC_ALL=C sort; } >"$next"
chmod 0644 "$next"
mv -fT "$next" core/mutations.tsv
echo "mutate: all ${#diffs[@]} mutations were killed, clean binary $(head -c 12 "$work/clean.w0")"
