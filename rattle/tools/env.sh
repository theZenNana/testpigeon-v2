#!/usr/bin/env bash
# The paths, the names from unicorn.config.json and the functions shared by the tools. Read it with `source`, from any
# directory. No project name and no fixed path: everything that differs between projects comes from the config or
# from the environment.
#   UNICORN_CACHE_BASE    the parent of the caches, by default ~/.cache/unicorn-cache
#   UNICORN_BAZEL_ROOT    the Bazel output user root, by default one per worktree, from the hash of its real path
#   UNICORN_DISK_CACHE    finished builds and proofs, shared by the worktrees of one project
#   UNICORN_REPO_CACHE    the external repositories. Downloads are off, so they must already be there
#   UNICORN_RATTLE_DIR    the Rattle checkout given to --override_module
#   UNICORN_METRICS_DIR   the root of the logs, outside git
#   UNICORN_BAZEL_JOBS    replaces bazelJobs from the config
#   BAZEL                 the Bazel binary

UNICORN_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
UNICORN_CONFIG=$UNICORN_ROOT/unicorn.config.json

fail() { echo "$(basename "$0" .sh): FAILED, $*" >&2; exit 1; }
sha() { sha256sum "$1" | cut -d' ' -f1; }

[ -f "$UNICORN_CONFIG" ] && [ ! -L "$UNICORN_CONFIG" ] || fail "$UNICORN_CONFIG is missing (or is a symlink)"
# A required field that is missing stops jq, so it never gets here as the text `null`. The two defaults are those of
# tools/config.ts, and only for an absent field: a null is refused.
mapfile -t _config < <(jq -r '({transport: "sync-worker", sandbox: "host-bwrap"} + .
        | [.binaryName, .wireCrate, .wirePath, .header, .transport, .sandbox, .rattleRevision]
        | map(if type == "string" then . else error("a required field is missing or is not a string") end))
    + [(.projectName // ""), (.bazelJobs // 4 | tostring)] | .[]' "$UNICORN_CONFIG")
[ ${#_config[@]} -eq 9 ] || fail "$UNICORN_CONFIG cannot be read"
UNICORN_BINARY=${_config[0]} UNICORN_WIRE_CRATE=${_config[1]} UNICORN_WIRE_PATH=${_config[2]}
UNICORN_HEADER=${_config[3]} UNICORN_TRANSPORT=${_config[4]} UNICORN_SANDBOX=${_config[5]}
UNICORN_RATTLE_REVISION=${_config[6]}
UNICORN_BAZEL_JOBS=${UNICORN_BAZEL_JOBS:-${_config[8]}}

# The values end up in Bazel labels and in paths, so their shape is checked here, not where they are used.
[[ $UNICORN_BINARY =~ ^[a-z][a-z0-9_]*$ ]] || fail "invalid binaryName: $UNICORN_BINARY"
[[ $UNICORN_WIRE_CRATE =~ ^[a-z][a-z0-9_]*$ ]] || fail "invalid wireCrate: $UNICORN_WIRE_CRATE"
[[ $UNICORN_WIRE_PATH =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*(/[A-Za-z0-9_][A-Za-z0-9._-]*)*$ ]] || fail "invalid wirePath: $UNICORN_WIRE_PATH"
[[ $UNICORN_HEADER =~ ^(v2-14|legacy-13)$ ]] || fail "invalid header: $UNICORN_HEADER"
[[ $UNICORN_TRANSPORT =~ ^(sync-worker|async-effect)$ ]] || fail "invalid transport: $UNICORN_TRANSPORT"
[[ $UNICORN_SANDBOX =~ ^(host-bwrap|docker-seccomp)$ ]] || fail "invalid sandbox: $UNICORN_SANDBOX"
[[ $UNICORN_RATTLE_REVISION =~ ^[0-9a-f]{40}$ ]] || fail "rattleRevision is not a 40-character git SHA: $UNICORN_RATTLE_REVISION"

# The project name: from the config, then from the environment (the copies of the mutation workers have no git), then
# the name of the repository. The common git directory is the same in every worktree, so they share the disk cache.
if [ -z "${_config[7]}" ] && [ -z "${UNICORN_PROJECT:-}" ]; then
    _git=$(git -C "$UNICORN_ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || _git=$UNICORN_ROOT/.git
    UNICORN_PROJECT=$(basename "$(dirname "$_git")")
fi
UNICORN_PROJECT=${_config[7]:-$UNICORN_PROJECT}
[[ $UNICORN_PROJECT =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*$ ]] || fail "invalid project name: $UNICORN_PROJECT. Set projectName in the config"
unset _config _git

UNICORN_CACHE=${UNICORN_CACHE_BASE:-${XDG_CACHE_HOME:-$HOME/.cache}/unicorn-cache}/$UNICORN_PROJECT
# Each worktree has its own server and its own lock, so it does not wait for another one.
UNICORN_BAZEL_ROOT=${UNICORN_BAZEL_ROOT:-$UNICORN_CACHE/bazel/$(printf %s "$UNICORN_ROOT" | sha256sum | cut -c1-16)}
UNICORN_DISK_CACHE=${UNICORN_DISK_CACHE:-$UNICORN_CACHE/disk}
UNICORN_REPO_CACHE=${UNICORN_REPO_CACHE:-$UNICORN_CACHE/repos}
UNICORN_RATTLE_DIR=${UNICORN_RATTLE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/rattle/rattle}
UNICORN_METRICS_DIR=${UNICORN_METRICS_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/unicorn-metrics}
BAZEL=${BAZEL:-$(command -v bazel 2>/dev/null || printf '%s' "${XDG_CACHE_HOME:-$HOME/.cache}/rattle/bazel")}
UNICORN_CORE=.bazel/bin/core/$UNICORN_BINARY
export UNICORN_PROJECT UNICORN_BAZEL_JOBS UNICORN_DISK_CACHE UNICORN_REPO_CACHE UNICORN_RATTLE_DIR UNICORN_METRICS_DIR BAZEL

# Every required option, written out, plus four checked values. No `try-import`: Bazel starts with
# --nosystem_rc --nohome_rc --noworkspace_rc, so nothing from another bazelrc reaches it.
unicorn_write_bazelrc() { # <file> <rattle checkout> <repository cache> <disk cache> <jobs>
    [ $# -eq 5 ] || fail "unicorn_write_bazelrc takes 5 arguments"
    local dest=$1 rattle=$2 repos=$3 disk=$4 jobs=$5 dir
    for dir in "$rattle" "$repos" "$disk"; do
        # No spaces or newlines: a path may not bring one more option into the file.
        [[ $dir =~ ^/[A-Za-z0-9._/@+-]+$ && $dir != *..* && -d $dir ]] || fail "not the absolute path of an existing directory: $dir"
    done
    [[ $jobs =~ ^[1-9][0-9]?$ && $jobs -le 32 ]] || fail "jobs is not an integer between 1 and 32: $jobs"
    [ ! -L "$dest" ] || fail "$dest is a symlink"
    cat >"$dest" <<RC
common --repository_disable_download
build --incompatible_strict_action_env
build --sandbox_default_allow_network=false
build --@rules_rust//rust/toolchain/channel=nightly
build --remote_download_outputs=all
build --run_validations
build --symlink_prefix=.bazel/
test --test_output=errors
test --flaky_test_attempts=1
common --override_module=rattle=$rattle
common --repository_cache=$repos
build --disk_cache=$disk
build --jobs=$jobs
RC
}

# The directories of the rules crates, without core: each has a BUILD.bazel, a library and a native test.
unicorn_crate_dirs() {
    local roots=(rules)
    [[ $UNICORN_WIRE_PATH == rules/* ]] || roots+=("$UNICORN_WIRE_PATH")
    (cd "$UNICORN_ROOT" && find "${roots[@]}" -name BUILD.bazel -printf '%h\n' 2>/dev/null | LC_ALL=C sort)
}

# The Bazel roots. `//rules/...` is a Bazel error as long as rules/ has no package.
unicorn_roots() {
    echo //core/...
    unicorn_crate_dirs | sed -E 's|^(rules)/.*|\1|' | LC_ALL=C sort -u | sed 's|.*|//&/...|'
}

# The first target in the BUILD.bazel of a directory: the library of the crate.
unicorn_crate_target() { # <directory>
    local name
    name=$(sed -nE 's/^ *name = "([^"]+)",$/\1/p' "$UNICORN_ROOT/$1/BUILD.bazel" | head -n 1)
    [ -n "$name" ] || fail "$1/BUILD.bazel has no target with a name"
    echo "//$1:$name"
}

# The judge. --self, --skip-registry and --sources are the arguments that the tools here use.
unicorn_lint() {
    [ -f "$UNICORN_ROOT/tools/lint/index.ts" ] || fail "tools/lint/index.ts is missing"
    (cd "$UNICORN_ROOT" && node tools/lint/index.ts "$@")
}

# The digest of the sources, the one the lint compares with the first line of core/mutations.tsv. Computed in one
# place, in the lint.
unicorn_sources_digest() {
    local digest
    digest=$(unicorn_lint --sources) || fail "lint --sources failed"
    [[ $digest =~ ^[0-9a-f]{64}$ ]] || fail "lint --sources did not print a SHA-256: $digest"
    echo "$digest"
}

# The slice is optional: without one, a run writes no telemetry row. One that is set must be a valid name.
unicorn_check_slice() {
    [ -z "${UNICORN_SLICE:-}" ] || [[ $UNICORN_SLICE =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*$ ]] ||
        fail "invalid UNICORN_SLICE: $UNICORN_SLICE. Use the name of the slice you are working on, for example UNICORN_SLICE=B3, or leave it unset"
}

# One row in runs.jsonl, written by tools/metrics.py, only when UNICORN_SLICE is set. Telemetry does not change the
# result of a run: when it fails, that is only reported.
unicorn_metrics() { # <kind> <exit code> <start> <end> [options for `metrics.py record`]
    [ -n "${UNICORN_SLICE:-}" ] && [ -f "$UNICORN_ROOT/tools/metrics.py" ] && [ -z "${UNICORN_NO_METRICS:-}" ] || return 0
    (cd "$UNICORN_ROOT" && python3 -I tools/metrics.py record --project "$UNICORN_PROJECT" --slice "$UNICORN_SLICE" \
        --kind "$1" --exit-code "$2" --start "$3" --end "$4" "${@:5}") ||
        echo "$(basename "$0" .sh): telemetry was not written" >&2
}
