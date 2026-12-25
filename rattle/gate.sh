#!/bin/bash
# Poarta de livrare: unelte, audit, dovezi, teste, artefacte, rulare izolată, apoi instalare în rattle/bin.
# Diagnostic fără bwrap: TP2_SKIP_BWRAP=1 rattle/gate.sh --skip-bwrap. Atunci nu instalează nimic.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

R=$HOME/.cache/rattle-dovezi/rattle
export BAZEL=${BAZEL:-$HOME/.cache/rattle-dovezi-rust/bazel}
REVISION=3237c1496bb7566637d2bacf51c67d8c984d4e56
BAZEL_SHA=7f775b54bbec487efaf0f49ccda1d2ed02cd34f582edfdd6aeeec76e39ef585c
RATTLE_SHA=f33002fbf311d44a0c1d4df229dbcbed5bdb06e401a992fb12f615fdc35747e0

fail() { echo "gate: $*" >&2; exit 1; }
sha() { sha256sum "$1" | cut -d' ' -f1; }

skip=no
if [ "${1:-}" = --skip-bwrap ]; then
    [ "${TP2_SKIP_BWRAP:-}" = 1 ] || fail "--skip-bwrap cere și TP2_SKIP_BWRAP=1"
    skip=yes
elif [ $# -ne 0 ]; then
    fail "argument necunoscut: $1"
fi

# 1. Uneltele sunt exact cele verificate.
[ "$(git -C "$R" rev-parse HEAD)" = "$REVISION" ] || fail "altă revizie Rattle"
[ -z "$(git -C "$R" status --porcelain --untracked-files=no)" ] || fail "surse Rattle modificate"
[ ! -e "$R/user.bazelrc" ] || fail "există $R/user.bazelrc"
[ "$(sha "$BAZEL")" = "$BAZEL_SHA" ] || fail "alt binar Bazel"
[ "$(sha "$R/build/rattle")" = "$RATTLE_SHA" ] || fail "alt binar rattle"

# 2. Nimic nu ocolește dovezile.
mapfile -t builds < <(find . -name 'bazel-*' -prune -o \( -name BUILD.bazel -o -name BUILD -o -name '*.bzl' \) -print)
mapfile -t sources < <(find . -name 'bazel-*' -prune -o -name '*.rt' -print)
[ ${#builds[@]} -gt 0 ] && [ ${#sources[@]} -gt 0 ] || fail "nu găsesc sursele"
if grep -nE 'proved *= *False|unproved|axioms|proves_on_build *= *False|cc_deps|rust_deps' "${builds[@]}" .bazelrc user.bazelrc; then
    fail "opțiune interzisă în Bazel"
fi
if grep -nE 'dialect *\( *Rust|\bunsafe\b|\bextern\b' "${sources[@]}"; then fail "cod interzis în .rt"; fi
[ -z "$(find . -name 'bazel-*' -prune -o -name '*.rs' -print)" ] || fail "fișierele .rs sunt în dialectul Rust"
rules=$(cat "${builds[@]}" | grep -cE '^rattle_(library|binary|test)\(')
proved=$(cat "${builds[@]}" | grep -cE '^ *proved = True,$')
[ "$rules" = "$proved" ] || fail "$rules ținte, dar $proved cu proved = True"

# 3. Dovezi și teste. Fișierele unui build reușit rămân pe disc după unul picat, deci le citim abia după exit 0.
export TP2_KIND=gate
./b build --run_validations //src/tp2_core:tp2_core
mapfile -t tests < <(./b query 'tests(//...)' 2>/dev/null | grep '^//')
[ ${#tests[@]} -gt 0 ] || fail "nu găsesc teste"
./b test --run_validations --nocache_test_results --test_output=all "${tests[@]}"

# 4. Artefactele.
bin=bazel-bin/src/tp2_core/tp2_core
harnesses=()
for test in "${tests[@]}"; do
    path=${test#//}
    harnesses+=("bazel-bin/${path/://}_harness")
    io="bazel-bin/${path/://}_io_harness"
    # Fără teste cu clauze io, acest executabil e gol: 0 octeți, inclusiv teorema și verdictul.
    [ -e "$io" ] && [ -e "$io.theorem" ] && [ -e "$io.verdict" ] || fail "lipsește $io"
    if [ -s "$io" ]; then harnesses+=("$io"); else echo "$io: 0 B, niciun test cu io"; fi
done
for file in "$bin" "${harnesses[@]}"; do
    [ -s "$file.theorem" ] || fail "$file: teoremă goală"
    [ -s "$file.verdict" ] || fail "$file: verdict gol"
    cmp "$file" "$file.verdict"
    [ ! -e "$file.verdict.axioms" ] || fail "$file: are axiome"
    [ ! -e "$file.unproved" ] || fail "$file: are părți nedovedite"
    head=$(readelf -h "$file")
    [[ $head == *ELF64* && $head == *X86-64* ]] || fail "$file: nu e ELF64 x86-64"
    echo "$file: $(stat -Lc %s "$file") B, $(sha "$file")"
done

# 5. Rulare izolată.
if [ "$skip" = yes ]; then
    echo "gate: restul a trecut, dar bwrap NU a fost rulat și nu am instalat nimic"
    exit 0
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
run() {
    /usr/bin/bwrap --unshare-all --die-with-parent --new-session --clearenv \
        --ro-bind "$(realpath "$bin")" /app --chdir / -- /app <"$1" >"$2"
}
printf 'TP2 1 0 2\n-5 1 5:he\nlo\n7 0 0:\n' >"$work/request"
run "$work/request" "$work/reply"
cmp "$work/request" "$work/reply"
printf 'TP2 1 0 1\n7 0 0:\n\n' >"$work/request"
code=0
run "$work/request" "$work/reply" || code=$?
[ "$code" = 2 ] && [ ! -s "$work/reply" ] || fail "o cerere cu octeți în plus a dat codul $code"

# 6. Instalare. Între cele două mutări digestul nu se potrivește, deci consola refuză binarul.
tree=$(git ls-files -z --cached --others --exclude-standard . | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
mkdir -p bin
install -m 0555 "$bin" bin/tp2_core.next
printf '{ "sha256": "%s", "rattleTree": "%s" }\n' "$(sha bin/tp2_core.next)" "$tree" >bin/manifest.json.next
mv -f bin/tp2_core.next bin/tp2_core
mv -f bin/manifest.json.next bin/manifest.json
cat bin/manifest.json

# 7. Adaptorul și testul diferențial, pe binarul instalat.
cd ..
TP2_REQUIRE_BINARY=1 pnpm exec tsx --test console/rattle.test.ts console/rattle-vectors.test.ts
echo "gate: totul a trecut"
