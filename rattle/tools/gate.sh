#!/usr/bin/env bash
# The delivery gate, in 9 steps in a fixed order, the cheap ones first. The candidate is copied into a private directory
# with no write permission, and from there on everything is checked on the copy. Publication is the last step.
# Step 1 also runs gen-wire --check on every domain and gen-dispatch --check on the dispatcher, and refuses one written by
# hand, unless legacyDomains in unicorn.config.json allows it.
# Usage: [UNICORN_SLICE=<slice>] tools/gate.sh [--cold] [--allow-dirty] [--skip-mutations]
#   --cold            ignores the saved results and requires, from the Bazel execution log, that the proofs of every
#                     crate and the verdict of every binary, the tests included, ran now, in linux-sandbox
#   --allow-dirty     local trial on an uncommitted tree. Publishes nothing
#   --skip-mutations  local trial without mutations. Publishes nothing and cannot be combined with --cold
# Bazel reads only the bazelrc written by tools/b: neither .bazelrc, nor the user's or the system's.
#   UNICORN_BAZEL_SHA256, UNICORN_RATTLE_BIN_SHA256   when set, the two binaries must have these digests
#   UNICORN_GATE_EVIDENCE   when set, a directory that gets a copy of the build log and, with --cold, of the execution
#                           log and of the rows required from it. For CI artifacts: the gate never reads them back
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
source tools/env.sh

is_elf() { local head; head=$(readelf -h "$1") && [[ $head == *ELF64* && $head == *X86-64* ]]; }

# grep exits with 1 when it finds nothing and with 2 when it could not read a file. Only 1 means "clean".
absent() { # <grep arguments>
    local code=0
    grep "$@" >&2 || code=$?
    [ "$code" -eq 1 ] || fail "grep exited with $code, and only 1 means clean: grep $*"
}

# The tree of the repository, without the two files that the gate writes and that are committed after it.
tree_changes() {
    local top prefix
    top=$(git rev-parse --show-toplevel) && prefix=$(git rev-parse --show-prefix) || fail "the gate needs a git repository"
    git -C "$top" status --porcelain --untracked-files=all -- . \
        ":(exclude)${prefix}core/manifest.sha256" ":(exclude)${prefix}core/mutations.tsv" || fail "git status"
}

# The execution log of a --cold build. Every Rattle action must have run now, in the sandbox, with success.
# One validator reads the whole log as JSON and compares values, never text: an entry that cannot be read, or one that
# is not an action with a mnemonic, fails the log instead of being skipped. A missing field does not pass as "no
# cache": cacheHit must be the boolean false, runner exactly the string "linux-sandbox" and exitCode the integer 0.
verify_cold_log() { # <exec.json> <file with the required rows: "Mnemonic //target">
    python3 -I - "$1" "$2" <<'PY' || fail "--cold: the execution log does not show that every proof ran now"
import collections, json, re, sys

def fail(message):
    sys.exit("--cold: " + message)

def entry_object(pairs):
    entry = dict(pairs)
    # The last value would win, so the first one could say anything.
    if len(entry) != len(pairs):
        fail("an entry of the execution log has the same key twice")
    return entry

def no_constant(name):
    fail("the execution log has %s, which is not JSON" % name)

# shortcut: the whole log is held in memory, read it in pieces when a log no longer fits
with open(sys.argv[1], encoding="utf-8") as file:
    text = file.read()
# Bazel writes one indented object after another. One object per line is read the same way.
decoder = json.JSONDecoder(object_pairs_hook=entry_object, parse_constant=no_constant)
blank = re.compile(r"[ \t\r\n]*")
entries, at = [], blank.match(text).end()
while at < len(text):
    try:
        entry, at = decoder.raw_decode(text, at)
    except ValueError as error:
        fail("the execution log is not JSON after entry %d: %s" % (len(entries), error))
    entries.append(entry)
    at = blank.match(text, at).end()

counts, ran = collections.Counter(), set()
for number, entry in enumerate(entries, 1):
    if type(entry) is not dict or type(entry.get("mnemonic")) is not str:
        fail("entry %d of the execution log is not an action with a mnemonic: %s" % (number, json.dumps(entry)[:200]))
    mnemonic = entry["mnemonic"]
    if not mnemonic.startswith("Rattle"):
        continue
    label, hit, runner, code = (entry.get(key) for key in ("targetLabel", "cacheHit", "runner", "exitCode"))
    row = "%s %s cacheHit=%s runner=%s exit=%s" % (
        mnemonic, label if type(label) is str else json.dumps(label), json.dumps(hit), json.dumps(runner), json.dumps(code))
    # With --define=checked=take a step copies a saved result instead of checking.
    if mnemonic == "RattleTake":
        fail("a saved result was taken instead of checked: " + row)
    # bool is a subclass of int in Python, so the types are compared exactly.
    if not (type(label) is str
            and type(hit) is bool and hit is False
            and type(runner) is str and runner == "linux-sandbox"
            and type(code) is int and code == 0):
        fail("not run now, in linux-sandbox, with success: " + row)
    counts[mnemonic] += 1
    ran.add((mnemonic, label))

for step in ("RattleTheorem", "RattleVerdict", "RattleContracts", "RattleTyping"):
    if not counts[step]:
        fail("no %s action in the log" % step)
with open(sys.argv[2], encoding="utf-8") as file:
    needed = file.read().splitlines()
if not needed:
    fail("no required row")
for row in needed:
    if tuple(row.split(" ", 1)) not in ran:
        fail(row + " is not in the log as run now")
for row in needed:
    print("ran now: %s cacheHit=false linux-sandbox exit=0" % row)
PY
}

# What step 4 left, copied out for a person to read. A copy that fails is reported and changes no verdict.
keep_evidence() {
    [ -n "${UNICORN_GATE_EVIDENCE:-}" ] || return 0
    local file
    for file in build.log exec.json needed; do
        [ ! -f "$work/$file" ] || { mkdir -p "$UNICORN_GATE_EVIDENCE" && cp -f "$work/$file" "$UNICORN_GATE_EVIDENCE/"; } ||
            echo "gate: WARNING, $file was not copied to $UNICORN_GATE_EVIDENCE" >&2
    done
}

# The manifest: a new file, opened exclusively in a directory the gate has just made, fsync, then a single rename.
# No open follows symlinks, so nothing placed there beforehand can be written through.
publish_manifest() { # <the manifest line>
    python3 -I - "$1" <<'PY' || fail "the manifest could not be published"
import os, stat, sys

core = os.open("core", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    if stat.S_ISLNK(os.lstat("manifest.sha256", dir_fd=core).st_mode):
        sys.exit("core/manifest.sha256 is a symlink")
except FileNotFoundError:
    pass
stage = ".manifest.%d" % os.getpid()
os.mkdir(stage, 0o700, dir_fd=core)
staged = os.open(stage, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=core)
try:
    fd = os.open("manifest.sha256", os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o444, dir_fd=staged)
    try:
        data = sys.argv[1].encode()
        if os.write(fd, data) != len(data):
            sys.exit("incomplete write")
        os.fsync(fd)
    finally:
        os.close(fd)
    os.rename("manifest.sha256", "manifest.sha256", src_dir_fd=staged, dst_dir_fd=core)
    os.fsync(core)
finally:
    try:
        os.unlink("manifest.sha256", dir_fd=staged)
    except FileNotFoundError:
        pass
    os.rmdir(stage, dir_fd=core)
PY
}

# The binary goes into bin/<sha>/, a directory nobody writes to afterwards, then the manifest names it. The old
# versions in bin/ stay: a process that already started may still run from them.
install_candidate() { # <the checked copy> <sha256>
    local snap=$1 sha=$2 path next
    [[ $sha =~ ^[0-9a-f]{64}$ ]] && [ "$(sha "$snap")" = "$sha" ] || fail "the copy does not have the digest $sha"
    for path in bin core core/manifest.sha256 "bin/$sha" "bin/$sha/$UNICORN_BINARY"; do
        [ ! -L "$path" ] || fail "$path is a symlink"
    done
    mkdir -p bin
    if [ ! -e "bin/$sha" ]; then
        next=$(mktemp -d bin/.next.XXXXXX)
        install -m 0555 "$snap" "$next/$UNICORN_BINARY"
        chmod 0555 "$next"
        mv -T "$next" "bin/$sha"
    fi
    [ ! -L "bin/$sha" ] && [ ! -L "bin/$sha/$UNICORN_BINARY" ] || fail "bin/$sha contains a symlink"
    cmp -s "$snap" "bin/$sha/$UNICORN_BINARY" || fail "bin/$sha/$UNICORN_BINARY is not the candidate"
    [ "$(stat -c %a "bin/$sha" "bin/$sha/$UNICORN_BINARY" | tr '\n' ' ')" = '555 555 ' ] || fail "bin/$sha is writable"
    publish_manifest "$sha  $UNICORN_BINARY"$'\n'
}

# The generated files are still, byte for byte, what their generators write: the codec of every domain, and the router. Only a
# domain in legacyDomains may lack a schema.json, and only a project with such domains may have a router without the banner of
# gen-dispatch. The lint (L13) has the same rules; here they hold with the generators run as commands.
check_generated() {
    local domain name schema wires wire code legacy
    legacy=$(jq -r '.legacyDomains // [] | .[]' "$UNICORN_CONFIG") || fail "$UNICORN_CONFIG cannot be read"
    while IFS= read -r name; do
        [ -n "$name" ] || continue
        [ -d "rules/$name" ] && [ ! -L "rules/$name" ] || fail "legacyDomains entry does not exist under rules/: $name"
        # An empty directory would reserve the name for a new domain by hand.
        [ -n "$(find "rules/$name" -mindepth 1 -maxdepth 2 -name BUILD.bazel -type f -print -quit)" ] ||
            fail "legacyDomains entry has no crate (BUILD.bazel) under rules/: $name"
    done <<<"$legacy"
    for domain in rules/*/; do
        domain=${domain%/}
        [ -d "$domain" ] || continue
        [ ! -L "$domain" ] || fail "$domain is a symlink"
        # The crate of primitives may live in rules/ too. It is not a domain.
        [[ $UNICORN_WIRE_PATH/ != "$domain"/* ]] || continue
        schema=$domain/schema.json
        mapfile -t wires < <(find "$domain" -mindepth 1 -maxdepth 1 -name '*_wire' | LC_ALL=C sort)
        if [ -e "$schema" ] || [ -L "$schema" ]; then
            [ ${#wires[@]} -eq 1 ] || fail "$schema needs exactly one *_wire directory next to it, found ${#wires[@]}"
            node tools/gen-wire.ts --check --out "${wires[0]}" "$schema" ||
                fail "${wires[0]} is not what gen-wire writes from $schema. Regenerate it with tools/gen-wire.ts, never edit it by hand"
            grep -qxF -- "${domain#rules/}" <<<"$legacy" || [ -f "${wires[0]%_wire}_dispatch/BUILD.bazel" ] ||
                fail "${wires[0]%_wire}_dispatch/BUILD.bazel is missing, so the router cannot reach $domain"
            continue
        fi
        # Without its schema a generated crate could be edited freely.
        for wire in "${wires[@]}"; do
            code=0
            grep -rlF 'GENERATED BY unicorn gen-wire' "$wire" >&2 || code=$?
            [ "$code" -eq 1 ] || fail "$wire has generated files (or cannot be read), but $schema is missing"
        done
        grep -qxF -- "${domain#rules/}" <<<"$legacy" || fail "$domain: domain without schema.json; new domains must use scaffold + gen-wire + gen-dispatch"
    done
    code=0
    grep -qF 'GENERATED BY unicorn gen-dispatch' core/src/respond.rt || code=$?
    if [ "$code" -eq 0 ] || { [ "$UNICORN_HEADER" = v2-14 ] && [ -z "$legacy" ]; }; then
        [ -f tools/gen-dispatch.ts ] || fail "core/src/respond.rt is generated, but tools/gen-dispatch.ts is missing"
        node tools/gen-dispatch.ts --root "$UNICORN_ROOT" --check ||
            fail "the dispatcher is not what gen-dispatch writes. Regenerate it with tools/gen-dispatch.ts, never edit it by hand"
    fi
}

step_lint() {
    echo "=== [1/9] Lint, kit-sync, generated files, clean git tree, bazelrc ==="
    unicorn_lint --self
    unicorn_lint --skip-registry
    # Every project with unicorn.config.json must carry unicorn.lock and match it; no local file can bypass this.
    [ -f unicorn.lock ] && [ ! -L unicorn.lock ] || fail "unicorn.lock is missing (or is a symlink). Run tools/kit-sync.sh --kit <kit> --target $UNICORN_ROOT and commit the lock"
    tools/kit-sync.sh --check --target "$UNICORN_ROOT"
    # After the lock: the generators that judge are the ones of the kit.
    check_generated
    local dirty
    dirty=$(tree_changes)
    if [ -n "$dirty" ]; then
        [ -n "$allow_dirty" ] || fail "dirty git tree, commit first (or --allow-dirty for a local trial):"$'\n'"$dirty"
        echo "gate: WARNING, dirty git tree. Local trial, nothing is published:"$'\n'"$dirty" >&2
    fi
    # git status says nothing about a file marked --assume-unchanged or --skip-worktree; ls-files -v shows it with
    # another letter.
    git -C "$(git rev-parse --show-toplevel)" ls-files -v >"$work/index"
    absent -n '^[^H]' "$work/index"
    mkdir -p "$UNICORN_DISK_CACHE" "$UNICORN_REPO_CACHE"
    unicorn_write_bazelrc "$work/bazelrc" "$UNICORN_RATTLE_DIR" "$UNICORN_REPO_CACHE" "$UNICORN_DISK_CACHE" "$UNICORN_BAZEL_JOBS"
    absent -nE 'unproved|axioms|proved *= *False|run_validations *(=| ) *(0|false|no)|norun_validations|import|checked=' \
        .bazelrc "$work/bazelrc"
    # A new option in .bazelrc must also be written in tools/env.sh, otherwise the gate would build differently from the rest.
    grep -vE '^[[:space:]]*(#|$)' .bazelrc >"$work/flags" || fail ".bazelrc has no options"
    absent -vxFf "$work/bazelrc" "$work/flags"
}

step_tools() {
    echo "=== [2/9] The tools and the Rattle checkout ==="
    local tool changes
    for tool in "$BAZEL" bwrap cc jq node python3 git flock patch readelf sha256sum; do
        command -v "$tool" >/dev/null || fail "the tool $tool is missing"
    done
    [ "$(git -C "$UNICORN_RATTLE_DIR" rev-parse HEAD)" = "$UNICORN_RATTLE_REVISION" ] ||
        fail "the Rattle checkout in $UNICORN_RATTLE_DIR is not at revision $UNICORN_RATTLE_REVISION"
    # A new file gets into a crate through a glob, so the untracked ones count too.
    changes=$(git -C "$UNICORN_RATTLE_DIR" status --porcelain --untracked-files=all) || fail "git status in the Rattle checkout"
    [ -z "$changes" ] || fail "the Rattle checkout is not clean:"$'\n'"$changes"
    git -C "$UNICORN_RATTLE_DIR" ls-files -v >"$work/index"
    absent -n '^[^H]' "$work/index"
    local bazel_sha rattle_sha=-
    bazel_sha=$(sha "$(command -v "$BAZEL")")
    [ ! -f "$UNICORN_RATTLE_DIR/build/rattle" ] || rattle_sha=$(sha "$UNICORN_RATTLE_DIR/build/rattle")
    [ "$bazel_sha" = "${UNICORN_BAZEL_SHA256:-$bazel_sha}" ] || fail "another Bazel binary: $bazel_sha"
    [ "$rattle_sha" = "${UNICORN_RATTLE_BIN_SHA256:-$rattle_sha}" ] || fail "another rattle binary: $rattle_sha"
    echo "tools: rattle ${UNICORN_RATTLE_REVISION:0:12}, bazel ${bazel_sha:0:12}, build/rattle ${rattle_sha:0:12}"
}

step_graph() {
    echo "=== [3/9] The Bazel graph ==="
    local all dir count entry path
    all=$(printf '%s + ' "${roots[@]}")
    all=${all% + }
    tools/b query --output=build "$all" >"$work/query" || fail "bazel query"
    absent -nE 'proved *= *False|(axioms|unproved|unproved_tests|cc_deps|rust_deps) *= *\[[^]]|name *= *"[^"]*_dev"' "$work/query"
    tools/b query "tests($all)" >"$work/tests" || fail "bazel query tests"
    mapfile -t tests < <(grep '^//' "$work/tests")
    mapfile -t crates < <(unicorn_crate_dirs)
    [ ${#crates[@]} -gt 0 ] || fail "no rules crate"
    # One native test per crate, no more and no fewer.
    [ "${#tests[@]}" -eq "${#crates[@]}" ] || fail "${#tests[@]} native tests for ${#crates[@]} crates"
    for dir in "${crates[@]}"; do
        count=$(printf '%s\n' "${tests[@]}" | grep -c "^//$dir:" || true)
        [ "$count" -eq 1 ] || fail "$count native tests in $dir, exactly one is required"
    done
    # A crate that does not reach the binary is proved for nothing: its rules do not run.
    tools/b cquery --output=label "deps(//core:$UNICORN_BINARY)" >"$work/linked" || fail "bazel cquery"
    sed 's/ (.*//' "$work/linked" | LC_ALL=C sort -u >"$work/linked.labels"
    libraries=()
    for dir in "${crates[@]}"; do
        libraries+=("$(unicorn_crate_target "$dir")")
        grep -qxF "${libraries[-1]}" "$work/linked.labels" || fail "${libraries[-1]} does not reach //core:$UNICORN_BINARY"
    done
    # From the Rattle checkout, the graph uses only what git tracks, plus the binary build/rattle. Step 2 checked the
    # tracked and the untracked files; the ones git ignores are checked here, before any build action.
    tools/b cquery --output=label "deps($all)" >"$work/used" || fail "bazel cquery"
    tools/b query "buildfiles($all)" >>"$work/used" || fail "bazel query buildfiles"
    # As paths too, because the package may end before, in or after the directory: //:build/x, //build:x, //build/x:y.
    sed -nE 's|^@+rattle[+~]?//([^ ]*).*|\1|p' "$work/used" | sed 's|:|/|; s|^/||' | LC_ALL=C sort -u >"$work/paths"
    [ -s "$work/paths" ] || fail "the graph uses nothing from @rattle//"
    git -C "$UNICORN_RATTLE_DIR" ls-files --others --ignored --exclude-standard --directory >"$work/ignored"
    while IFS= read -r entry; do
        entry=${entry%/}
        while IFS= read -r path; do
            [[ $path != "$entry" && $path != "$entry"/* ]] || [ "$path" = build/rattle ] ||
                fail "the graph uses $path from the Rattle checkout, which git ignores"
        done <"$work/paths"
    done <"$work/ignored"
}

step_build() {
    echo "=== [4/9] Proofs, build and native tests ==="
    local journal=() it
    # Without clean, a build that is already done starts no action, so no proof that it runs now either.
    if [ ${#cold[@]} -gt 0 ]; then
        tools/b clean
        journal=("--execution_log_json_file=$work/exec.json")
    fi
    tools/b build "${cold[@]}" "${journal[@]}" "${roots[@]}" 2>&1 | tee "$work/build.log" || fail "the proofs or the build fail"
    if [ ${#cold[@]} -gt 0 ]; then
        absent -E '^INFO: [0-9]+ processes:.*(disk|remote) cache hit' "$work/build.log"
        {
            printf '%s\n' "RattleTheorem //core:$UNICORN_BINARY" "RattleVerdict //core:$UNICORN_BINARY"
            for it in "${libraries[@]}"; do printf '%s\n' "RattleContracts $it" "RattleTyping $it" "RattleTheorem $it"; done
            for it in "${tests[@]}"; do printf '%s\n' "RattleVerdict ${it}_harness" "RattleVerdict ${it}_io_harness"; done
        } >"$work/needed"
        verify_cold_log "$work/exec.json" "$work/needed"
        keep_evidence
        rm -f "$work/exec.json"
    fi
    tools/b test --nocache_test_results "${cold[@]}" "${tests[@]}" || fail "the native tests fail"
}

step_snapshot() {
    echo "=== [5/9] The private copy of the candidate ==="
    local test path file forbidden
    mkdir "$work/snap"
    SNAP=$work/snap/$UNICORN_BINARY
    cp "$UNICORN_CORE" "$SNAP"
    chmod 0555 "$SNAP"
    chmod 0500 "$work/snap"
    cmp "$SNAP" "$UNICORN_CORE.verdict" || fail "the binary is not the one in the verdict"
    [ -s "$UNICORN_CORE.theorem" ] || fail "empty theorem"
    is_elf "$SNAP" || fail "the candidate is not ELF64 x86-64"
    SHA=$(sha "$SNAP")
    for test in "${tests[@]}"; do
        path=${test#//}
        file=.bazel/bin/${path/://}_harness
        [ -s "$file" ] || fail "$file is missing"
        cmp "$file" "$file.verdict" || fail "$file is not the one in the verdict"
        is_elf "$file" || fail "$file is not ELF64 x86-64"
    done
    forbidden=$(find -L .bazel/bin \( -name '*.axioms' -o -name '*.unproved' \) -print)
    [ -z "$forbidden" ] || fail "forbidden artifacts: $forbidden"
    SOURCES=$(unicorn_sources_digest)
    echo "candidate: $(stat -c %s "$SNAP") B, sha256 $SHA, ${#tests[@]} proved native tests"
}

step_final() {
    echo "=== [8/9] Final checks ==="
    [ "$(unicorn_sources_digest)" = "$SOURCES" ] || fail "the sources changed since step 5"
    [ "$(sha "$SNAP")" = "$SHA" ] || fail "the copy of the candidate changed since step 5"
    [ -z "$(find -L .bazel/bin \( -name '*.axioms' -o -name '*.unproved' \) -print)" ] || fail "forbidden artifacts after the mutations"
    if [ -n "$skip_mutations" ]; then
        unicorn_lint --skip-registry
        return
    fi
    [ "$(head -n 1 core/mutations.tsv)" = "# sources $SOURCES binary $SHA" ] || fail "core/mutations.tsv is not written for these sources and this candidate"
    # The lint compares the registry with the manifest. It reads the line that step 9 will publish from a private file,
    # so core/manifest.sha256 is neither written nor replaced before the lint with the registry has passed.
    printf '%s  %s\n' "$SHA" "$UNICORN_BINARY" >"$work/candidate.manifest.sha256"
    unicorn_lint --manifest "$work/candidate.manifest.sha256" || fail "the lint with the registry fails on the candidate manifest. Nothing was published"
}

# Runs only after step 8 has passed whole. Nothing here can fail a check and take a publication back.
step_publish() {
    echo "=== [9/9] Atomic publication ==="
    install_candidate "$SNAP" "$SHA"
}

main() {
    cold=() allow_dirty='' skip_mutations=''
    while [ $# -gt 0 ]; do
        case $1 in
        # On its own, --noremote_accept_cached still takes results from --disk_cache.
        --cold) cold=(--noremote_accept_cached --disk_cache=) ;;
        --allow-dirty) allow_dirty=1 ;;
        --skip-mutations) skip_mutations=1 ;;
        *) fail "unknown argument: $1" ;;
        esac
        shift
    done
    [ ${#cold[@]} -eq 0 ] || [ -z "$allow_dirty$skip_mutations" ] || fail "--cold cannot be combined with --allow-dirty or --skip-mutations"
    unicorn_check_slice
    export UNICORN_KIND=gate-step

    # Globals: the exit trap also runs after main has returned.
    work=$(mktemp -d) begin=$SECONDS start=$(date +%s.%N)
    finish() {
        local code=$?
        # Also after a failure, when the logs say why.
        keep_evidence
        chmod -R u+w "$work" && rm -rf "$work"
        unicorn_metrics gate "$code" "$start" "$(date +%s.%N)" --target "//core:$UNICORN_BINARY" \
            --cache "$([ ${#cold[@]} -gt 0 ] && echo cold || echo warm)"
    }
    trap finish EXIT
    mapfile -t roots < <(unicorn_roots)

    step_lint
    step_tools
    step_graph
    step_build
    step_snapshot
    echo "=== [6/9] Mutations ==="
    if [ -n "$skip_mutations" ]; then
        echo "gate: WARNING, the mutations are skipped (--skip-mutations). Local trial, nothing is published" >&2
    else
        UNICORN_CANDIDATE_SHA=$SHA tools/mutate.sh || fail "the mutations did not pass (code $?)"
    fi
    echo "=== [7/9] The full oracle and the conformance suite, on the clean copy ==="
    tools/oracle.sh --bin "$SNAP" --digest "$SHA" --conformance || fail "the oracle or the conformance suite fails on the candidate (code $?)"
    step_final
    if [ -n "$allow_dirty$skip_mutations" ]; then
        echo "=== GATE: local trial passed in $((SECONDS - begin)) s, sha256 $SHA. Nothing published ==="
        return
    fi
    step_publish
    echo "=== GATE PASS in $((SECONDS - begin)) s, sha256 $SHA ==="
}

# With `source`, for the tests, only the functions remain.
[[ ${BASH_SOURCE[0]} != "$0" ]] || main "$@"
