#!/usr/bin/env bash
# The oracle on one given binary: the vector tests of the domains and, on request, the conformance suite of the transport.
# Usage: tools/oracle.sh [--bin <path>] [--digest <sha256>] [--domain <directory>] [--conformance]
#   --bin          the binary under judgment. Without it //core:<binaryName> is built from the sources first
#   --digest       the SHA-256 that the binary must have
#   --domain       only the tests of one domain: `01-name`, `rules/01-name`, `core` or the path of the wire crate
#   --conformance  also runs conformance/run.ts
# The exit code says who failed, so that a pair mutation does not pass as killed by an infrastructure error:
#   0  all the tests passed
#   1  a domain test failed with AssertionError, and nothing in its output is a sign of failed infrastructure. The
#      only code that kills a mutation
#   2  infrastructure error, reported on stderr with `INFRA_ERROR:`: timeout, bwrap, wrong digest, missing file,
#      crash, any exit code of the tests above 1, any failure without AssertionError, and any failure whose output
#      has a sign of failed infrastructure, also when an AssertionError is next to it
# The tests are <domain>/tests/*.test.ts, run with `node --test` in one process. A project that runs them another way
# provides an executable tests/oracle-runner, which gets `--domain <directory>` when one is asked for. Both get the
# binary in a temporary root shaped like the installed one, so the client goes through the same checks as in production:
#   UNICORN_ORACLE_ROOT    the root, with bin/<sha>/<binaryName> and core/manifest.sha256
#   UNICORN_ORACLE_BIN     the path of the binary in it
#   UNICORN_ORACLE_SHA256  its digest
#   UNICORN_ORACLE_TIMEOUT seconds for one suite, by default 600
set -euo pipefail
origin=$PWD
cd "$(dirname "${BASH_SOURCE[0]}")/.."
infra() { echo "INFRA_ERROR: $*" >&2; exit 2; }
# A broken config is infrastructure too, not a failed test.
(source tools/env.sh) || infra "tools/env.sh cannot be read"
source tools/env.sh

bin='' digest='' domain='' conformance=''
while [ $# -gt 0 ]; do
    case $1 in
    --bin) bin=${2:-} && shift ;;
    --digest) digest=${2:-} && shift ;;
    --domain) domain=${2:-} && shift ;;
    --conformance) conformance=1 ;;
    *) infra "unknown argument: $1" ;;
    esac
    shift
done

if [ -z "$bin" ]; then
    tools/b build "//core:$UNICORN_BINARY" >&2 || infra "the binary does not build from the sources"
    bin=$UNICORN_CORE
elif [[ $bin != /* ]]; then
    bin=$origin/$bin
fi
[ -f "$bin" ] || infra "the binary $bin is missing"
actual=$(sha "$bin") || infra "the binary $bin cannot be read"
[ "$actual" = "${digest:-$actual}" ] || infra "wrong digest: $bin has $actual, not $digest"
head=$(readelf -h "$bin" 2>&1) && [[ $head == *ELF64* ]] || infra "$bin is not an ELF64"
command -v bwrap >/dev/null || infra "bwrap is missing"
timeout=${UNICORN_ORACLE_TIMEOUT:-600}
[[ $timeout =~ ^[1-9][0-9]*$ ]] || infra "UNICORN_ORACLE_TIMEOUT is not a number of seconds: $timeout"

# What runs, decided before any test: a domain without tests is an error, not a pass.
runner=()
if [ -e tests/oracle-runner ]; then
    [ -x tests/oracle-runner ] && [ ! -L tests/oracle-runner ] || infra "tests/oracle-runner is not a regular executable"
    runner=(tests/oracle-runner)
    [ -z "$domain" ] || runner+=(--domain "$domain")
else
    if [ -n "$domain" ]; then
        [ -d "$domain" ] || domain=rules/$domain
        [[ $domain != *..* && $domain != /* && -d $domain ]] || infra "the domain $domain is missing"
        dirs=("$domain")
    else
        dirs=(core)
        [[ $UNICORN_WIRE_PATH == rules/* ]] || dirs+=("$UNICORN_WIRE_PATH")
        [ ! -d rules ] || dirs+=(rules)
    fi
    mapfile -t files < <(find "${dirs[@]}" -path '*/tests/*.test.ts' -type f 2>/dev/null | LC_ALL=C sort)
    [ ${#files[@]} -gt 0 ] || infra "no oracle test (tests/*.test.ts) in: ${dirs[*]}"
    # All the test files in the one process of the runner. With a process per file, node reports a file that has a
    # failed test and then exits with 2, or is stopped by a signal, as a plain failed test: its exit code is lost.
    runner=(node --test --test-isolation=none --test-reporter=spec "${files[@]}")
fi
[ -z "$conformance" ] || [ -f conformance/run.ts ] || infra "conformance/run.ts is missing"

root=$(mktemp -d)
cleanup() { chmod -R u+w "$root" && rm -rf "$root"; }
trap cleanup EXIT
mkdir -p "$root/bin/$actual" "$root/core"
install -m 0555 "$bin" "$root/bin/$actual/$UNICORN_BINARY"
chmod 0555 "$root/bin/$actual"
printf '%s  %s\n' "$actual" "$UNICORN_BINARY" >"$root/core/manifest.sha256"
export UNICORN_ORACLE_ROOT=$root UNICORN_ORACLE_BIN=$root/bin/$actual/$UNICORN_BINARY UNICORN_ORACLE_SHA256=$actual

# What a failed sandbox, process, timer or file leaves in the output of a suite. tools/mutate.sh has the same list.
infra_signs='INFRA_ERROR|InfraError|bwrap:|timed out|ETIMEDOUT|SIGKILL|SIGTERM|SIGABRT|SIGSEGV|EACCES|ENOENT|ENOMEM|spawnSync .* E|process exited with code [^01]|exited with code [2-9]|exited with code [0-9]{2,}|uncaughtException|ERR_WORKER'

# Runs one suite and judges its output. Only the exit code 1, with AssertionError and no sign of infrastructure, exits with 1.
suite() { # <name> <command>...
    local name=$1 out=$root/$1.out code
    set +e
    NO_COLOR=1 timeout --kill-after=10 "$timeout" "${@:2}" 2>&1 | tee "$out"
    code=${PIPESTATUS[0]}
    set -e
    [ "$code" -ne 0 ] || return 0
    [ "$code" -ne 124 ] && [ "$code" -ne 137 ] || infra "$name: timeout after $timeout s"
    # Only 1 is the code of a failed test. Above it the runner itself failed or was stopped by a signal, and an
    # AssertionError in its output changes nothing.
    [ "$code" -eq 1 ] || infra "$name: exited with $code, and only 1 is a failed test"
    # Before AssertionError is looked for: a test that failed on a broken sandbox says nothing about the rules.
    ! grep -qE -- "$infra_signs" "$out" || infra "$name: the output has a sign of failed infrastructure ($(grep -m1 -oE -- "$infra_signs" "$out")), so the failure does not count"
    grep -q 'AssertionError' "$out" || infra "$name: exited with 1 without AssertionError"
    return 1
}

failed=0
suite oracle "${runner[@]}" || failed=1
if [ -n "$conformance" ]; then
    # The conformance suite judges the transport, not the rules: when it fails, no mutation is killed.
    suite conformance node --test --test-reporter=spec conformance/run.ts || infra "the conformance suite failed"
fi
[ "$(sha "$UNICORN_ORACLE_BIN")" = "$actual" ] || infra "the binary changed during the run"
exit "$failed"
