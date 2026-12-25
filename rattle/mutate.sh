#!/bin/bash
# Strică pe rând codul cu fiecare diff din tests/mutations, într-o copie, și cere ca dovada numită să pice.
# Prima linie a unui diff e `expect: <funcție>`. La final, copia curată trebuie să dea din nou același binar.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
source=$PWD
# Cale fixă: Bazel ține câte un director de ieșire pentru fiecare cale de workspace.
copy=$HOME/.cache/testpigeon2-mutate
fail() { echo "mutate: $*" >&2; exit 1; }
sums() { (cd "$1" && find . -name 'bazel-*' -prune -o -path ./bin -prune -o -type f -print0 | sort -z | xargs -0 sha256sum); }

mkdir "$copy" || fail "altă rulare folosește $copy, sau a fost oprită forțat"
log=$(mktemp)
clean() {
    TP2_KIND=mutate "$copy/b" shutdown || true
    rm -rf "$copy" "$log"
}
trap clean EXIT
tar --exclude='./bazel-*' --exclude=./bin -cf - . | tar -xf - -C "$copy"
before=$(sums "$source")
[ "$before" = "$(sums "$copy")" ] || fail "copia diferă de sursă"

export TP2_KIND=mutation
count=0
for diff in "$source"/tests/mutations/*.diff; do
    [ -s "$diff" ] || fail "nu găsesc mutații"
    name=$(basename "$diff")
    expect=$(sed -n '1s/^expect: //p' "$diff")
    [ -n "$expect" ] || fail "$name: lipsește linia expect"
    patch -d "$copy" -p1 -F0 -s --no-backup-if-mismatch <"$diff"
    code=0
    "$copy/b" build --run_validations //src/tp2_core:tp2_core >"$log" 2>&1 || code=$?
    [ "$code" -ne 0 ] || fail "$name: mutația a TRECUT"
    grep -qF "\`$expect\` has goals that its tactic doesn't prove" "$log" || {
        tail -40 "$log" >&2
        fail "$name: a picat, dar nu pe dovada lui $expect"
    }
    patch -d "$copy" -p1 -F0 -s -R --no-backup-if-mismatch <"$diff"
    echo "$name: exit $code, pică dovada lui $expect"
    count=$((count + 1))
done

[ "$before" = "$(sums "$copy")" ] || fail "copia nu a revenit la sursa curată"
[ "$before" = "$(sums "$source")" ] || fail "sursa s-a schimbat în timpul rulării"
TP2_KIND=mutate "$copy/b" build --run_validations //src/tp2_core:tp2_core >"$log" 2>&1 || { tail -40 "$log" >&2; fail "sursa curată nu trece"; }
built=$(sha256sum <"$copy/bazel-bin/src/tp2_core/tp2_core")
if [ -e bin/tp2_core ]; then
    [ "$built" = "$(sha256sum <bin/tp2_core)" ] || fail "sursa curată dă alt binar decât rattle/bin/tp2_core"
fi
echo "mutate: $count mutații respinse, sursa curată dă $built"
