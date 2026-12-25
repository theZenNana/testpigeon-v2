#!/usr/bin/env bash
# The delivery gate. It checks the tools before it starts them, and the build graph before it builds. The candidate is then
# copied into a private directory that cannot be written to, and everything after that checks the copy. Installing is the last
# step, once all the rest has passed.
# --cold ignores saved results and wants Bazel's execution log to show that the theorem of each crate and the verdict of the
# binary ran now, in linux-sandbox. The same holds for the contracts and typing of each crate and for the verdicts of its test.
# --cold also wants a clean working tree, so that its result belongs to a commit.
# Bazel reads only the bazelrc written below: not .bazelrc, not tools/user.bazelrc, nor those of the user and the system.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

R=$HOME/.cache/rattle-dovezi/rattle
# A directory of the Rattle checkout with packages of other projects. Git may not know them, and nothing here may use them.
LOOSE=pachete
cache=${TP2_CACHE_DIR:-$HOME/.cache}
export BAZEL=${BAZEL:-$HOME/.cache/rattle-dovezi-rust/bazel}
export TP2_KIND=gate
REVISION=3237c1496bb7566637d2bacf51c67d8c984d4e56
BAZEL_SHA=7f775b54bbec487efaf0f49ccda1d2ed02cd34f582edfdd6aeeec76e39ef585c
RATTLE_SHA=f33002fbf311d44a0c1d4df229dbcbed5bdb06e401a992fb12f615fdc35747e0

fail() { echo "gate: PICAT, $*" >&2; exit 1; }
sha() { sha256sum "$1" | cut -d' ' -f1; }
# grep ends with 1 when nothing matches and with 2 when it could not read a file. Only 1 is clean.
absent() {
    local rc=0
    grep "$@" >&2 || rc=$?
    [ "$rc" -eq 1 ]
}
is_elf() { local head; head=$(readelf -h "$1") && [[ $head == *ELF64* && $head == *X86-64* ]]; }

cold=()
case ${1:-} in
'') ;;
# Alone, --noremote_accept_cached still takes results from --disk_cache.
--cold) cold=(--noremote_accept_cached --disk_cache=) ;;
*) fail "argument necunoscut: $1" ;;
esac
if [ ${#cold[@]} -gt 0 ]; then
    changes=$(git status --porcelain --untracked-files=all) || fail "git status"
    [ -z "$changes" ] || fail "--cold wants a clean working tree:"$'\n'"$changes"
fi

work=$(mktemp -d)
cleanup() { chmod -R u+w "$work" && rm -rf "$work"; }
trap cleanup EXIT
begin=$SECONDS

# Of the machine's own file only these four settings count, and any other line stops the gate.
module=$R repositories=$cache/testpigeon2-bazel/cache/repos/v1 disk=$cache/testpigeon2-bazel-disk jobs=4
mkdir -p "$disk"
if [ -e tools/user.bazelrc ]; then
    while IFS= read -r line || [ -n "$line" ]; do
        [[ ! $line =~ ^[[:space:]]*(#.*)?$ ]] || continue
        [[ $line =~ ^(common|build)[[:space:]]+--(override_module=rattle|repository_cache|disk_cache|jobs)=([^[:space:]]+)[[:space:]]*$ ]] ||
            fail "tools/user.bazelrc may only set override_module=rattle, repository_cache, disk_cache and jobs, not: $line"
        case ${BASH_REMATCH[2]} in
        override_module=rattle) module=${BASH_REMATCH[3]} ;;
        repository_cache) repositories=${BASH_REMATCH[3]} ;;
        disk_cache) disk=${BASH_REMATCH[3]} ;;
        jobs) jobs=${BASH_REMATCH[3]} ;;
        esac
    done <tools/user.bazelrc
fi
# As in tools/b, the environment comes first.
repositories=${TP2_REPO_CACHE:-$repositories} disk=${TP2_DISK_CACHE:-$disk}
[ "$module" = "$R" ] || fail "tools/user.bazelrc overrides rattle with $module, but the gate checks $R"
for directory in "$module" "$repositories" "$disk"; do
    [[ $directory =~ ^/[A-Za-z0-9._/@+-]+$ && -d $directory ]] || fail "not the absolute path of a directory: $directory"
done
[[ $jobs =~ ^[1-9][0-9]{0,2}$ ]] || fail "jobs is not a positive number: $jobs"
export TP2_REPO_CACHE=$repositories TP2_DISK_CACHE=$disk
cat >"$work/gate.bazelrc" <<RC
common --repository_disable_download
common --override_module=rattle=$module
common --repository_cache=$repositories
build --incompatible_strict_action_env
build --sandbox_default_allow_network=false
build --@rules_rust//rust/toolchain/channel=nightly
build --remote_download_outputs=all
build --run_validations
build --symlink_prefix=.bazel/
build --disk_cache=$disk
build --jobs=$jobs
test --test_output=errors
test --flaky_test_attempts=1
RC
bazel() { tools/b --nosystem_rc --nohome_rc --noworkspace_rc "--bazelrc=$work/gate.bazelrc" "$@"; }

echo "=== [1/7] Linter ==="
node tools/lint.ts --self
node tools/lint.ts --skip-registry
absent -nE 'unproved|axioms|proved *= *False|run_validations *= *(0|false)|norun_validations' .bazelrc || fail "opțiune interzisă în bazelrc"
# A new flag of .bazelrc has to be written above too, or the gate would build in another way than `rattle/run build`.
grep -vE '^(#|try-import |$)' .bazelrc >"$work/flags" || fail ".bazelrc has no flags"
absent -vxFf "$work/gate.bazelrc" "$work/flags" || fail "the gate does not have these flags of .bazelrc"

echo "=== [2/7] Uneltele, apoi țintele și graful Bazel ==="
# The tools come first: even a Bazel query runs that binary and loads the rules of the checkout.
[ "$(git -C "$R" rev-parse HEAD)" = "$REVISION" ] || fail "altă revizie Rattle"
changes=$(git -C "$R" status --porcelain --untracked-files=no) || fail "git status in the Rattle checkout"
[ -z "$changes" ] || fail "surse Rattle modificate"
# A new file enters a crate through its glob.
changes=$(git -C "$R" status --porcelain --untracked-files=all -- . ":(exclude)$LOOSE") || fail "git status in the Rattle checkout"
[ -z "$changes" ] || fail "files that Git does not know in the Rattle checkout:"$'\n'"$changes"
[ ! -e "$R/user.bazelrc" ] || fail "checkoutul Rattle are user.bazelrc"
[ "$(sha "$BAZEL")" = "$BAZEL_SHA" ] || fail "alt binar Bazel"
[ "$(sha "$R/build/rattle")" = "$RATTLE_SHA" ] || fail "alt binar rattle"
echo "unelte: rattle ${REVISION:0:12}, bazel ${BAZEL_SHA:0:12}"
bazel query --output=build '//core:all + //rules/...' >"$work/query" 2>"$work/query.err" || { cat "$work/query.err" >&2; fail "bazel query"; }
absent -nE 'proved *= *False|(axioms|unproved|cc_deps|rust_deps) *= *\[[^]]|name *= *"[^"]*_dev"' "$work/query" || fail "atribut sau țintă interzisă în Bazel"
mapfile -t tests < <(bazel query 'tests(//rules/...)' 2>/dev/null | grep '^//')
crates=$(find rules -name BUILD.bazel | wc -l)
[ "${#tests[@]}" -eq "$crates" ] || fail "${#tests[@]} teste native la $crates crate-uri"
# Two directories of the checkout were not compared with Git: $LOOSE, and build/, which Git ignores. The graph may use nothing
# of the first and only build/rattle of the second, whose digest was checked above. No build action has run yet.
bazel cquery --output=label 'deps(//core:tp2_core + //rules/...)' >"$work/used" 2>"$work/used.err" || { cat "$work/used.err" >&2; fail "bazel cquery"; }
bazel query 'buildfiles(//core:all + //rules/...)' >>"$work/used" 2>"$work/used.err" || { cat "$work/used.err" >&2; fail "bazel query"; }
# As paths, because the package may end before, inside or after the directory: //:build/x, //build:x, //build/x:y.
sed -nE 's|^@+rattle[+~]?//([^ ]*).*|\1|p' "$work/used" | sed 's|:|/|; s|^/||' | LC_ALL=C sort -u >"$work/paths"
absent -E "^$LOOSE(/|\$)" "$work/paths" || fail "the build uses $LOOSE/ of the Rattle checkout, which was not checked"
# Compared as a whole, so labels in a form this does not know fail too.
[ "$(grep -E '^build(/|$)' "$work/paths")" = build/rattle ] || { grep -E '^build(/|$)' "$work/paths" >&2 || true; fail "from build/ of the Rattle checkout the build may use build/rattle, and nothing else"; }

echo "=== [3/7] Dovezi, build și teste native ==="
# Without clean, a finished build starts no action, so nothing would show that the proofs run now.
journal=()
if [ ${#cold[@]} -gt 0 ]; then
    bazel clean
    journal=("--execution_log_json_file=$work/exec.json")
fi
bazel build --run_validations "${cold[@]}" "${journal[@]}" //core:tp2_core //rules/... 2>&1 | tee "$work/build.log"
if [ ${#cold[@]} -gt 0 ]; then
    absent -E '^INFO: [0-9]+ processes:.*(disk|remote) cache hit' "$work/build.log" || fail "--cold a luat rezultate din cache"
    # A missing field does not count as "not cached": the line wants the false written in the log.
    jq -r 'select(.mnemonic | IN("RattleContracts", "RattleTyping", "RattleTheorem", "RattleVerdict", "RattleTake"))
        | "\(.mnemonic) \(.targetLabel) cacheHit=\(.cacheHit) \(.runner) exit=\(.exitCode)"' "$work/exec.json" >"$work/proofs"
    rm "$work/exec.json"
    now='cacheHit=false linux-sandbox exit=0'
    absent -vE " $now\$" "$work/proofs" || fail "--cold: dovezile de mai sus nu au rulat acum"
    # With --define=checked=take a step copies a saved result instead of checking.
    absent '^RattleTake ' "$work/proofs" || fail "--cold: results were taken, not checked"
    mapfile -t libraries < <(find rules -name BUILD.bazel -printf '%h\n' | LC_ALL=C sort |
        while read -r dir; do echo "//$dir:$(sed -nE 's/^ *name = "([^"]+)",$/\1/p' "$dir/BUILD.bazel" | head -n 1)"; done)
    [ "${#libraries[@]}" -eq "$crates" ] || fail "--cold: ${#libraries[@]} teoreme cerute la $crates crate-uri"
    proved=('RattleTheorem //core:tp2_core' 'RattleVerdict //core:tp2_core')
    for it in "${libraries[@]}"; do proved+=("RattleContracts $it" "RattleTyping $it" "RattleTheorem $it"); done
    for it in "${tests[@]}"; do
        for harness in "${it}_harness" "${it}_io_harness"; do proved+=("RattleTheorem $harness" "RattleVerdict $harness"); done
    done
    for it in "${proved[@]}"; do
        grep -qxF "$it $now" "$work/proofs" || fail "--cold: $it nu apare în jurnal"
        echo "rulat acum: $it $now"
    done
fi
bazel test --run_validations --nocache_test_results "${cold[@]}" "${tests[@]}"

echo "=== [4/7] Copia privată a candidatului ==="
bin=.bazel/bin/core/tp2_core
mkdir "$work/snap"
SNAP=$work/snap/tp2_core
cp "$bin" "$SNAP"
chmod 0555 "$SNAP"
chmod 0500 "$work/snap"
cmp "$SNAP" "$bin.verdict"
[ -s "$bin.theorem" ] || fail "teoremă goală"
is_elf "$SNAP" || fail "candidatul nu e ELF64 x86-64"
SHA=$(sha "$SNAP")
for test in "${tests[@]}"; do
    path=${test#//}
    file=.bazel/bin/${path/://}_harness
    [ -s "$file" ] || fail "lipsește $file"
    cmp "$file" "$file.verdict"
    is_elf "$file" || fail "$file nu e ELF64 x86-64"
done
forbidden=$(find -L .bazel/bin/core .bazel/bin/rules \( -name '*.axioms' -o -name '*.unproved' \) -print)
[ -z "$forbidden" ] || fail "artefacte interzise: $forbidden"
echo "candidat: $(stat -c %s "$SNAP") B, sha256 $SHA, ${#tests[@]} teste native dovedite"

echo "=== [5/7] Mutații ==="
TP2_CANDIDATE_SHA=$SHA TP2_BAZELRC=$work/gate.bazelrc tools/mutate.sh
node tools/lint.ts

echo "=== [6/7] Oracolul diferențial pe copie, în bwrap ==="
tools/oracle.sh "$SNAP" "$SHA"
[ "$(sha "$SNAP")" = "$SHA" ] || fail "copia s-a schimbat"

echo "=== [7/7] Instalare ==="
# The binary goes under its digest, in a directory that nobody writes to again. The last step makes the manifest name it.
[ ! -L bin ] && [ ! -L "bin/$SHA" ] && [ ! -L core/manifest.sha256 ] || fail "bin/, bin/$SHA or core/manifest.sha256 is a symbolic link"
mkdir -p bin
if [ ! -e "bin/$SHA" ]; then
    next=$(mktemp -d bin/.next.XXXXXX)
    install -m 0555 "$SNAP" "$next/tp2_core"
    chmod 0555 "$next"
    mv -T "$next" "bin/$SHA"
fi
[ ! -L "bin/$SHA/tp2_core" ] && cmp "$SNAP" "bin/$SHA/tp2_core" || fail "bin/$SHA/tp2_core is not the candidate"
[ "$(stat -c %a "bin/$SHA" "bin/$SHA/tp2_core" | tr '\n' ' ')" = '555 555 ' ] || fail "bin/$SHA can be written to"
# For readers that do not know the path with the digest. Until the manifest changes, they refuse this binary.
next=$(mktemp bin/.next.XXXXXX)
install -m 0555 "$SNAP" "$next"
mv -fT "$next" bin/tp2_core
# One exclusive open (O_CREAT | O_EXCL | O_WRONLY) of a new name: no file or link that is already there can be written through.
next=core/.manifest.sha256.$(node -p 'crypto.randomUUID()')
node -e 'fs.writeFileSync(process.argv[1], process.argv[2], { flag: "wx", mode: 0o644 })' "$next" "$SHA  tp2_core"$'\n'
mv -fT "$next" core/manifest.sha256
echo "=== GATE PASS în $((SECONDS - begin)) s, sha256 $SHA ==="
