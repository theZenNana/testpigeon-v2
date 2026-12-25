#!/usr/bin/env bash
# Fiecare mutație trebuie omorâtă de cine spune antetul ei:
#   *.diff       strică un fișier din src/; dovada crate-ului trebuie să pice cu `# expect: <regex>`
#   *.pair.diff  strică la fel specs/ și src/; dovada trece, iar oracolul pică pe binar cu `# expect-oracle: <regex>`
# Fișierele atinse sunt copiate înainte și puse la loc după, și la întrerupere. Scrie core/mutations.tsv (regula L12).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
export TP2_KIND=mutate

candidate=.bazel/bin/core/tp2_core
fail() { echo "mutate: PICAT, $*" >&2; exit 1; }
sha() { sha256sum "$1" | cut -d' ' -f1; }

work=$(mktemp -d)
saved=()
restore() {
    for file in "${saved[@]}"; do cp -p "$work/saved/$file" "$file"; done
    saved=()
}
cleanup() { restore; kill $(jobs -p) 2>/dev/null || true; chmod -R u+w "$work" && rm -rf "$work"; }
trap cleanup EXIT
trap 'exit 130' INT TERM

tools/b build --run_validations //core:tp2_core >"$work/out" 2>&1 || { tail -n 30 "$work/out" >&2; fail "candidatul curat nu se dovedește"; }
before=$(sha "$candidate")
[ "$before" = "${TP2_CANDIDATE_SHA:-$before}" ] || fail "binarul construit nu e candidatul din poartă"

header() { sed -n "s/^#[[:space:]]*$1:[[:space:]]*//p" "$2" | head -n 1; }
# Trece mutația în registru, dacă ieșirea ei numește ce trebuia să pice. Altfel a picat din alt motiv.
killed() {
    local diff=$1 killer=$2 pattern=$3 out=$4 name line
    name=$(basename "$diff" .diff)
    line=$(grep -m1 -E -- "$pattern" "$out") || { tail -n 30 "$out" >&2; fail "[$name] a picat din alt motiv, fără /$pattern/"; }
    echo "mutate: [$name] omorâtă de $killer: ${line:0:140}"
    printf '%s\t%s\t%s\t%s\n' "$diff" "$(sha "$diff")" "$killer" "$pattern" >>"$work/rows"
}

mapfile -t diffs < <(find core rules -path '*/tests/mutations/*.diff' -type f | LC_ALL=C sort)
[ ${#diffs[@]} -gt 0 ] || fail "nu găsesc mutații"
declare -A oracles=()

for diff in "${diffs[@]}"; do
    name=$(basename "$diff" .diff)
    patch --dry-run -s -F0 -p1 <"$diff" >/dev/null || fail "[$name] nu se mai aplică"
    mapfile -t files < <(sed -nE 's|^\+\+\+ b/([^[:space:]]+).*|\1|p' "$diff")
    rm -rf "$work/saved"
    for file in "${files[@]}"; do
        mkdir -p "$work/saved/$(dirname "$file")"
        cp -p "$file" "$work/saved/$file"
    done
    saved=("${files[@]}")
    patch -s -F0 --no-backup-if-mismatch -p1 <"$diff"

    if [[ $diff == *.pair.diff ]]; then
        pattern=$(header expect-oracle "$diff")
        [ -n "$pattern" ] || fail "[$name] nu are # expect-oracle:"
        tools/b build --run_validations //core:tp2_core >"$work/out" 2>&1 ||
            { tail -n 30 "$work/out" >&2; fail "[$name] perechea nu se dovedește, deci nu încearcă oracolul"; }
        # O copie, ca binarul testat să nu se schimbe sub oracol.
        install -m 0555 "$candidate" "$work/$name.elf"
        restore
        mutant=$(sha "$work/$name.elf")
        [ "$mutant" != "$before" ] || fail "[$name] dă același binar"
        # Are copia lui de binar, deci poate rula cât se dovedesc celelalte mutații.
        tools/oracle.sh "$work/$name.elf" "$mutant" >"$work/$name.out" 2>&1 &
        oracles[$diff]=$!
    else
        pattern=$(header expect "$diff")
        [ -n "$pattern" ] || fail "[$name] nu are # expect:"
        crate=${files[0]%%/src/*}
        target=//$crate:$(sed -nE 's/^ *name = "([^"]+)",$/\1/p' "$crate/BUILD.bazel" | head -n 1)
        code=0
        tools/b build --run_validations "$target" >"$work/out" 2>&1 || code=$?
        restore
        [ "$code" -ne 0 ] || fail "[$name] a scăpat de dovadă pe $target"
        killed "$diff" proof "$pattern" "$work/out"
    fi
done

tools/b build --run_validations //core:tp2_core >"$work/out" 2>&1 || { tail -n 30 "$work/out" >&2; fail "sursele puse la loc nu se mai dovedesc"; }
[ "$(sha "$candidate")" = "$before" ] || fail "după mutații binarul e altul"
for diff in "${!oracles[@]}"; do
    name=$(basename "$diff" .diff)
    if wait "${oracles[$diff]}"; then fail "[$name] a scăpat de oracol"; fi
    killed "$diff" oracle "$(header expect-oracle "$diff")" "$work/$name.out"
done
{ printf '# path\tsha256\tkiller\tpattern\n'; LC_ALL=C sort "$work/rows"; } >core/mutations.tsv.next
mv -f core/mutations.tsv.next core/mutations.tsv
echo "mutate: toate cele ${#diffs[@]} mutații au fost omorâte, candidatul e același (${before:0:12})"
