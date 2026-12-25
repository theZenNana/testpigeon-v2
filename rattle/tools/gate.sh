#!/usr/bin/env bash
# Poarta de livrare. Candidatul e copiat întâi într-un director privat, fără drept de scriere; de acolo încolo totul se
# verifică pe copie. Instalarea e ultimul pas, după ce tot restul a trecut.
# --cold ignoră rezultatele salvate și cere, din jurnalul de execuție Bazel, ca teorema fiecărui crate și verdictul
# binarului să fi rulat acum, în linux-sandbox.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

R=$HOME/.cache/rattle-dovezi/rattle
export BAZEL=${BAZEL:-$HOME/.cache/rattle-dovezi-rust/bazel}
export TP2_KIND=gate
REVISION=3237c1496bb7566637d2bacf51c67d8c984d4e56
BAZEL_SHA=7f775b54bbec487efaf0f49ccda1d2ed02cd34f582edfdd6aeeec76e39ef585c
RATTLE_SHA=f33002fbf311d44a0c1d4df229dbcbed5bdb06e401a992fb12f615fdc35747e0

fail() { echo "gate: PICAT, $*" >&2; exit 1; }
sha() { sha256sum "$1" | cut -d' ' -f1; }
is_elf() { local head; head=$(readelf -h "$1") && [[ $head == *ELF64* && $head == *X86-64* ]]; }

cold=()
case ${1:-} in
'') ;;
# Singur, --noremote_accept_cached tot ia rezultate din --disk_cache.
--cold) cold=(--noremote_accept_cached --disk_cache=) ;;
*) fail "argument necunoscut: $1" ;;
esac

work=$(mktemp -d)
cleanup() { chmod -R u+w "$work" && rm -rf "$work"; }
trap cleanup EXIT
begin=$SECONDS

echo "=== [1/7] Linter și țintele Bazel ==="
node tools/lint.ts --self
node tools/lint.ts --skip-registry
if grep -nE 'unproved|axioms|proved *= *False|run_validations *= *(0|false)|norun_validations' .bazelrc tools/user.bazelrc; then
    fail "opțiune interzisă în bazelrc"
fi
tools/b query --output=build '//core:all + //rules/...' >"$work/query" 2>"$work/query.err" || { cat "$work/query.err" >&2; fail "bazel query"; }
if grep -nE 'proved *= *False|(axioms|unproved|cc_deps|rust_deps) *= *\[[^]]|name *= *"[^"]*_dev"' "$work/query"; then
    fail "atribut sau țintă interzisă în Bazel"
fi
mapfile -t tests < <(tools/b query 'tests(//rules/...)' 2>/dev/null | grep '^//')
crates=$(find rules -name BUILD.bazel | wc -l)
[ "${#tests[@]}" -eq "$crates" ] || fail "${#tests[@]} teste native la $crates crate-uri"

echo "=== [2/7] Uneltele ==="
[ "$(git -C "$R" rev-parse HEAD)" = "$REVISION" ] || fail "altă revizie Rattle"
[ -z "$(git -C "$R" status --porcelain --untracked-files=no)" ] || fail "surse Rattle modificate"
[ ! -e "$R/user.bazelrc" ] || fail "checkoutul Rattle are user.bazelrc"
[ "$(sha "$BAZEL")" = "$BAZEL_SHA" ] || fail "alt binar Bazel"
[ "$(sha "$R/build/rattle")" = "$RATTLE_SHA" ] || fail "alt binar rattle"
echo "unelte: rattle ${REVISION:0:12}, bazel ${BAZEL_SHA:0:12}"

echo "=== [3/7] Dovezi, build și teste native ==="
# Fără clean, un build deja făcut nu mai pornește nicio acțiune, deci nici dovada că rulează acum.
journal=()
if [ ${#cold[@]} -gt 0 ]; then
    tools/b clean
    journal=("--execution_log_json_file=$work/exec.json")
fi
tools/b build --run_validations "${cold[@]}" "${journal[@]}" //core:tp2_core //rules/... 2>&1 | tee "$work/build.log"
if [ ${#cold[@]} -gt 0 ]; then
    ! grep -qE '^INFO: [0-9]+ processes:.*(disk|remote) cache hit' "$work/build.log" || fail "--cold a luat rezultate din cache"
    # Un câmp lipsă nu trece drept „fără cache”: rândul cere false scris în jurnal.
    jq -r 'select(.mnemonic == "RattleTheorem" or .mnemonic == "RattleVerdict")
        | "\(.mnemonic) \(.targetLabel) cacheHit=\(.cacheHit) \(.runner) exit=\(.exitCode)"' "$work/exec.json" >"$work/proofs"
    rm "$work/exec.json"
    now='cacheHit=false linux-sandbox exit=0'
    if grep -vE " $now\$" "$work/proofs"; then fail "--cold: dovezile de mai sus nu au rulat acum"; fi
    mapfile -t proved < <(find core rules -name BUILD.bazel -printf '%h\n' | LC_ALL=C sort |
        while read -r dir; do echo "RattleTheorem //$dir:$(sed -nE 's/^ *name = "([^"]+)",$/\1/p' "$dir/BUILD.bazel" | head -n 1)"; done)
    [ "${#proved[@]}" -eq $((crates + 1)) ] || fail "--cold: ${#proved[@]} teoreme cerute la $crates crate-uri și binar"
    for it in "${proved[@]}" 'RattleVerdict //core:tp2_core'; do
        grep -qxF "$it $now" "$work/proofs" || fail "--cold: $it nu apare în jurnal"
        echo "rulat acum: $it $now"
    done
fi
tools/b test --run_validations --nocache_test_results "${cold[@]}" "${tests[@]}"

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
TP2_CANDIDATE_SHA=$SHA tools/mutate.sh
node tools/lint.ts

echo "=== [6/7] Oracolul diferențial pe copie, în bwrap ==="
tools/oracle.sh "$SNAP" "$SHA"
[ "$(sha "$SNAP")" = "$SHA" ] || fail "copia s-a schimbat"

echo "=== [7/7] Instalare ==="
# Între cele două mutări digestul nu se potrivește, deci consola refuză binarul.
mkdir -p bin
install -m 0555 "$SNAP" bin/tp2_core.next
printf '%s  tp2_core\n' "$SHA" >core/manifest.sha256.next
mv -f bin/tp2_core.next bin/tp2_core
mv -f core/manifest.sha256.next core/manifest.sha256
echo "=== GATE PASS în $((SECONDS - begin)) s, sha256 $SHA ==="
