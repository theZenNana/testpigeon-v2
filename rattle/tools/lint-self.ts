// `rattle/run lint --self`: fiecare regulă refuză ce trebuie și lasă în pace ce e bun.
import { readFileSync } from 'node:fs';
import {
  importsLemma, lintClient, lintConsumer, lintContracts, lintGuarantee, lintMutation, lintRegistry, lintText, type Finding,
} from './lint-rules.ts';

export function selfTest() {
  const run = (work: (found: Finding[]) => void) => { const found: Finding[] = []; work(found); return found.map(({ id }) => id); };
  const inText = (rel: string, text: string) => run((found) => lintText(rel, text, found));
  const RT = 'rules/01-x/a/src/x.rt', SPEC = 'rules/01-x/a/specs/X.antt', DIFF = 'rules/01-x/tests/mutations/m.diff';
  const simple = (expect: string, path = 'b/rules/01-x/a/src/x.rt', change = '-a\n+b') => run((found) => lintMutation(DIFF, `# expect: ${expect}\n+++ ${path}\n${change}\n`, found));
  const pair = (oracle: string, second = 'b/rules/01-x/a/src/x.rt') => run((found) =>
    lintMutation(DIFF.replace('.diff', '.pair.diff'), `# expect-killer: oracle\n# expect-oracle: ${oracle}\n+++ b/rules/01-x/a/specs/X.antt\n+++ ${second}\n-a\n+b\n`, found));
  const registry = (rows: string | undefined, pairs = true) => run((found) => lintRegistry(new Map([['m.diff', { sha: 'a', pair: false }], ['p.pair.diff', { sha: 'b', pair: pairs }]]), rows, found));
  const FN = 'pub fn f(x: u8) -> u8\n    ensures { result ≡ specs.f x }\n{\n    x\n}\n';
  const contract = (after: string | undefined) => run((found) => lintContracts(RT, FN, after, found));
  const guarantee = (lib: string, text: string) => run((found) => lintGuarantee(lib, text, found));
  const PINNED = '  always = AlwaysOfCalls specs.Serving;\n  may_panic = false;\nits_claim = refl';
  // Fișierele adevărate: o schimbare de formă în core nu trece pe lângă regulă.
  const [LIB, GUARANTEE] = ['Lib', 'Guarantee'].map((name) => readFileSync(`core/proofs/${name}.antt`, 'utf8'));
  const client = (text: string) => run((found) => lintClient(text, found));
  const CLIENT_OK = "'--unshare-all' '--clearenv' '--die-with-parent' '--new-session' '--ro-bind' 'core/manifest.sha256' createHash";

  const refused: [string, string, string[]][] = [
    ...['#[unconfined]', 'unsafe { }', 'extern "C" fn f();', '#![dialect(Rust)]', '#[dialect(Rust)]', 'panics_only_if { x ≡ 0 }', 'total_if { ⊤ }', 'spec { x }', 'choice_options'].map((it): [string, string, string[]] => ['L01', it, inText(RT, it)]),
    ['L01', 'proved = False', inText('rules/01-x/a/BUILD.bazel', '    proved = False,')],
    ['L01', '*_dev', inText('core/BUILD.bazel', '    name = "tp2_core_dev",')],
    ['L01', '--unproved în .bazelrc', inText('.bazelrc', 'build --unproved')],
    ['L01', 'types.X în specs/', inText(SPEC, 'x = types.HALF')],
    ['L01', 'constantă importată din types', inText(SPEC, 'from Rattle.a.types use\n    HALF, a-Case')],
    ['L02', 'fără proved', inText('rules/01-x/a/BUILD.bazel', 'rattle_library(\n    name = "x",\n)')],
    ['L02', 'proved comentat', inText('rules/01-x/a/BUILD.bazel', 'rattle_library(\n    # proved = True,\n)')],
    ['L02', 'binar fără o3', inText('core/BUILD.bazel', 'rattle_binary(\n    proved = True,\n    fallback = False,\n    whole_program = True,\n)')],
    ['L03', 'gaură', inText('rules/01-x/a/proofs/X.antt', 'f = ?')],
    ['L03', 'axiomă', inText('rules/01-x/a/proofs/X.antt', 'axiom f : ℕ')],
    ['L04', 'partial pe cod', inText(RT, `#[partial]\n${FN}`)],
    ['L05', 'Laws comentat', importsLemma('-- from Rattle.a.specs.Lemmas.Laws use x', 'Laws') ? [] : ['L05']],
    ['L05', 'Guarantee neimportat', guarantee('-- pub mod Guarantee', PINNED)],
    ['L05', 'mod Guarantee șters din core', guarantee(LIB.replace(/^pub mod Guarantee\n/m, ''), GUARANTEE)],
    ['L05', 'its_claim comentat', guarantee('pub mod Guarantee', PINNED.replace('its_claim', '-- its_claim'))],
    ['L06', 'contract slăbit', contract(FN.replace('specs.f x', 'result'))],
    ['L06', 'atribut adăugat', contract(`#[partial]\n${FN}`)],
    ['L06', 'funcție ștearsă', contract(undefined)],
    ['L07', 'fără ensures', inText(RT, 'pub fn f(x: u8) -> u8\n{\n    x\n}')],
    ['L07', 'tautologie', inText(RT, FN.replace('specs.f x', 'result'))],
    ['L07', 'tautologie între paranteze', inText(RT, FN.replace('specs.f x', '((result))'))],
    ['L07', 'ecuație tautologică între paranteze', inText(RT, FN.replace('result ≡ specs.f x', '(result ≡ result)'))],
    ['L08', 'test TS în rattle/', inText('tools/foo-check.ts', 'export const x = 1;')],
    ['L09', 'verificare comentată', inText(RT, '#[test]\nfn t() { /* assert!(x); */ }\nfn other() { assert!(y); }')],
    ['L09', 'assert!(true)', inText(RT, '#[test]\nfn t() { assert!(true); }')],
    ['L10', 'ramură `.*`', simple('x-f.*has goals|.*')],
    ['L10', '`has goals` singur', simple('has goals')],
    ['L10', '`..*has goals`', simple('..*has goals')],
    ['L10', '`expected type` singur', simple('expected type')],
    ['L10', '`expected type` lângă o ramură bună', simple('CleanEof|expected type.*')],
    ['L10', 'mutație în specs/', simple('x-f.*has goals', 'b/rules/01-x/a/specs/X.antt')],
    ['L10', 'doar comentariu', simple('x-f.*has goals', undefined, '-// a\n+// b')],
    ['L10', 'pereche cu timeout', pair('timeout')],
    ['L10', 'pereche în alt loc', pair('AssertionError', 'c/tools/x.ts')],
    ['L11', 'proces în rattle/', inText('tools/bad.ts', "import { spawnSync } from 'node:child_process';")],
    ['L11', 'binar pornit din altă parte', run((found) => lintConsumer('../console/x.ts', "run('rattle/bin/tp2_core')", found))],
    ['L11', 'client fără --clearenv', client(CLIENT_OK.replace('--clearenv', ''))],
    ['L11', 'client cu String()', client(`${CLIENT_OK}\nconst t = String(value);`)],
    ['L12', 'registru lipsă', registry(undefined)],
    ['L12', 'mutație neînregistrată', registry('p.pair.diff\tb\toracle\tx')],
    ['L12', 'mutație schimbată', registry('m.diff\tz\tproof\tx\np.pair.diff\tb\toracle\tx')],
    ['L12', 'mutație dispărută', registry('m.diff\ta\tproof\tx\np.pair.diff\tb\toracle\tx\nold.diff\tc\tproof\tx')],
    ['L12', 'nicio pereche', registry('m.diff\ta\tproof\tx\np.pair.diff\tb\tproof\tx', false)],
  ];
  const accepted: [string, string[]][] = [
    ['get_elem? și comentarii', inText('rules/01-x/a/proofs/X.antt', 'x = get_elem? xs 0 -- ? axiom')],
    ['tipuri importate în specs/', inText(SPEC, 'from Rattle.a.types use Large, a-Case\nx = Large')],
    ['funcție cu contract', inText(RT, FN)],
    ['test cinstit', inText(RT, '#[test]\n#[partial]\nfn t() {\n    assert!(f(1) == 2);\n}')],
    ['contract neschimbat, corp nou', contract(FN.replace('    x\n}', '    x + 0\n}'))],
    ['mutație simplă', simple('x-f.*has goals')],
    ['mutație cu egalitatea numită', simple('expected type.*◌≡◌.*0 2|CleanEof')],
    ['pereche', pair('AssertionError')],
    ['ecuație cu paranteze', inText(RT, FN.replace('specs.f x', '(specs.f (x))'))],
    ['Guarantee', guarantee('pub mod Guarantee', PINNED)],
    ['Guarantee din core', guarantee(LIB, GUARANTEE)],
    ['client izolat', client(CLIENT_OK)],
    ['registru la zi', registry('m.diff\ta\tproof\tx\np.pair.diff\tb\toracle\tx')],
  ];
  const wrong = [...refused.filter(([id, , ids]) => !ids.includes(id)).map(([id, name]) => `${id} nu a refuzat: ${name}`),
    ...accepted.filter(([, ids]) => ids.length).map(([name, ids]) => `${ids.join(' ')} a refuzat pe nedrept: ${name}`)];
  const missing = Array.from({ length: 12 }, (_, at) => `L${`${at + 1}`.padStart(2, '0')}`).filter((id) => !refused.some(([it]) => it === id));
  if (missing.length) wrong.push(`fără caz negativ: ${missing.join(' ')}`);
  if (wrong.length) {
    console.error(`lint --self: PICAT\n${wrong.join('\n')}`);
    process.exit(1);
  }
  console.log(`lint --self: PASS (${refused.length} cazuri refuzate pe L01-L12, ${accepted.length} acceptate)`);
}
