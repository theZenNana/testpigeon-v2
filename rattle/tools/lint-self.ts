// `rattle/run lint --self`: each rule refuses what it must and leaves alone what is right.
import { readFileSync } from 'node:fs';
import {
  countTests, functionsOf, importsLemma, lintClient, lintConsumer, lintContracts, lintEncoder, lintGuarantee, lintMutation, lintRegistry,
  lintText, type Finding,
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
  const contract = (after: string | undefined, before = FN) => run((found) => lintContracts(RT, before, after, found));
  // A contract on several lines, whose first line ends with the brace that used to end the header.
  const LONG = 'pub fn g(out: &mut Vec<u8>) -> bool\n    requires { length out.old < 9 }\n    ensures {\n        elim result [\n          | true ↦ (out.new ≡ specs.g out.old) × (length out.new < 9)\n          | false ↦ out.new ≡ out.old\n        ]\n    }\n{\n    if x { a } else { b }\n}\n';
  const DECOY = `const _D: &str = "\n${FN}";\n`;
  const promising = (equation: string) => inText(RT, FN.replace('result ≡ specs.f x', equation));
  const guarantee = (lib: string, text: string) => run((found) => lintGuarantee(lib, text, found));
  // The real files: a change of form in core does not slip past the rule.
  const [LIB, GUARANTEE] = ['Lib', 'Guarantee'].map((name) => readFileSync(new URL(`../core/proofs/${name}.antt`, import.meta.url), 'utf8'));
  const pinned = (from: string, to: string) => guarantee(LIB, GUARANTEE.replace(from, to));
  const client = (text: string) => run((found) => lintClient(text, found));
  const encoder = (text: string) => run((found) => lintEncoder('../console/rattle.ts', text, found));
  const consumer = (rel: string) => run((found) => lintConsumer(rel, "run('rattle/bin/tp2_core', process.env.TP2_RATTLE_BIN)", found));
  const CLIENT_OK = "'--unshare-all' '--clearenv' '--die-with-parent' '--new-session' '--ro-bind' 'core/manifest.sha256' createHash";

  const refused: [string, string, string[]][] = [
    ...['#[unconfined]', 'unsafe { }', 'extern "C" fn f();', '#![dialect(Rust)]', '#[dialect(Rust)]', 'panics_only_if { x ≡ 0 }', 'total_if { ⊤ }', 'spec { x }', 'choice_options'].map((it): [string, string, string[]] => ['L01', it, inText(RT, it)]),
    ['L01', 'proved = False', inText('rules/01-x/a/BUILD.bazel', '    proved = False,')],
    ['L01', '*_dev', inText('core/BUILD.bazel', '    name = "tp2_core_dev",')],
    ...['--unproved', '--norun_validations', '--run_validations=false', '--run_validations = 0', '--run_validations=no'].map((it): [string, string, string[]] => ['L01', `${it} în .bazelrc`, inText('.bazelrc', `build ${it}`)]),
    ['L01', 'unsafe after a string with //', inText(RT, 'fn f() { let s = "//"; unsafe { } }')],
    ['L01', 'unsafe after a nested comment with a quote', inText(RT, '/* /* */ " */ fn f() { unsafe { } } // "')],
    ['L01', 'unsafe after a comment that never closes', inText(RT, 'fn f() { x /*y; unsafe { } }')],
    ['L01', 'types.X în specs/', inText(SPEC, 'x = types.HALF')],
    ['L01', 'constantă importată din types', inText(SPEC, 'from Rattle.a.types use\n    HALF, a-Case')],
    ['L02', 'fără proved', inText('rules/01-x/a/BUILD.bazel', 'rattle_library(\n    name = "x",\n)')],
    ['L02', 'proved comentat', inText('rules/01-x/a/BUILD.bazel', 'rattle_library(\n    # proved = True,\n)')],
    ['L02', 'binar fără o3', inText('core/BUILD.bazel', 'rattle_binary(\n    proved = True,\n    fallback = False,\n    whole_program = True,\n)')],
    ['L03', 'gaură', inText('rules/01-x/a/proofs/X.antt', 'f = ?')],
    ['L03', 'axiomă', inText('rules/01-x/a/proofs/X.antt', 'axiom f : ℕ')],
    ['L03', 'block comment', inText('rules/01-x/a/proofs/Lib.antt', '{-\npub mod Guarantee\n-}')],
    ['L04', 'partial pe cod', inText(RT, `#[partial]\n${FN}`)],
    ['L04', 'partial on the same line', inText(RT, `#[partial] ${FN}`)],
    ['L04', 'partial among other attributes', inText(RT, `#[inline, partial] #[cold] ${FN}`)],
    ['L04', 'partial right after a test', inText(RT, `#[test]\nfn t() { assert!(x); }\n#[partial] ${FN}`)],
    ['L04', 'a partial crate', inText(RT, '#![partial]\n#[test]\nfn t() { assert!(x); }')],
    ['L05', 'Laws comentat', importsLemma('-- from Rattle.a.specs.Lemmas.Laws use x', 'Laws') ? [] : ['L05']],
    ['L05', 'Guarantee neimportat', guarantee('-- pub mod Guarantee', GUARANTEE)],
    ['L05', 'mod Guarantee șters din core', guarantee(LIB.replace(/^pub mod Guarantee\n/m, ''), GUARANTEE)],
    ['L05', 'its_claim comentat', pinned('its_claim = refl', '-- its_claim = refl')],
    ['L05', 'may_panic allowed', pinned('may_panic = false;', 'may_panic = true;')],
    ['L05', 'always weakened', pinned('always = AlwaysOfCalls specs.Serving;', 'always = λ _. Unit;')],
    ['L05', 'ensures without Exits', pinned('(specs.Exits status calls)', '(Unit {0})')],
    ['L05', 'Exits only in a comment', pinned('(specs.Exits status calls);', '(Unit {0}); -- (specs.Exits status calls);')],
    ['L05', 'specs under another alias', pinned('use Rattle.tp2_core.specs as specs', 'use Rattle.tp2_core.weak as specs')],
    ['L05', 'a second alias', pinned('use Rattle.tp2_core.specs as specs', 'use Rattle.tp2_core.specs as specs\nuse Rattle.tp2_core.weak as specs')],
    ['L05', 'a local definition', pinned('its_claim {𝓁}', 'AlwaysOfCalls = λ _ _. Unit\n\nits_claim {𝓁}')],
    ['L06', 'contract slăbit', contract(FN.replace('specs.f x', 'result'))],
    ['L06', 'atribut adăugat', contract(`#[partial]\n${FN}`)],
    ['L06', 'funcție ștearsă', contract(undefined)],
    ['L06', 'several-line ensures weakened', contract(LONG.replace('specs.g out.old', 'out.new'), LONG)],
    ['L06', 'last clause weakened', contract(LONG.replace('| false ↦ out.new ≡ out.old', '| false ↦ 0 + 0 ≡ 0'), LONG)],
    ['L06', 'requires added', contract(FN.replace('    ensures', '    requires { x < 3 }\n    ensures'))],
    ['L06', 'attribute lost behind a decoy', contract(FN.replace('pub fn', '#[inline]\npub fn') + DECOY.replace('pub fn', '#[total]\npub fn'), `#[total]\n${FN}`)],
    ['L06', 'same function twice', inText(RT, FN + FN)],
    ['L06', '#![total] removed', contract(FN, `#![total]\n${FN}`)],
    ['L06', '#![never_panics] commented out', contract(`// #![never_panics]\n${FN}`, `#![never_panics]\n${FN}`)],
    ['L06', '#![total] moved into a function', contract(FN.replace('    x\n', '    #![total]\n    x\n'), `#![total]\n${FN}`)],
    ['L07', 'fără ensures', inText(RT, 'pub fn f(x: u8) -> u8\n{\n    x\n}')],
    ['L07', 'tautologie', inText(RT, FN.replace('specs.f x', 'result'))],
    ['L07', 'tautologie între paranteze', inText(RT, FN.replace('specs.f x', '((result))'))],
    ['L07', 'ecuație tautologică între paranteze', inText(RT, FN.replace('result ≡ specs.f x', '(result ≡ result)'))],
    ...['result ≡ result + 0', 'result + 0 ≡ result', 'result ≡ specs.id result', 'result + 0 ≡ specs.f x', 'result ≡ x', 'result ≡ specs.f x ≡ x', '(result ≡ specs.f x) ⊎ (x ≡ x)', '(out.new ≡ specs.f x) × (length result < 9)']
      .map((it): [string, string, string[]] => ['L07', it, promising(it)]),
    ['L07', 'the contract is only in a nested comment', inText(RT, `/* /* */ ${FN} */ pub fn g(x: u8) -> u8 { x }`)],
    ['L07', 'constants only', promising('0 + 0 ≡ 0')],
    ['L07', 'constants beside the result', promising('(0 + 0 ≡ 0) × (length result < 9)')],
    ['L07', 'the result is never mentioned', promising('specs.f x ≡ specs.f x + 0')],
    ['L07', 'one equal pair among others', promising('(result ≡ specs.f x) × (x ≡ x)')],
    ['L07', 'equation only in a comment', promising('result ≡ result -- specs.f x\n')],
    ['L07', 'weak contract on one line with its attribute', inText(RT, '#[inline] pub fn f(x: u8) -> u8 { x }')],
    ['L07', 'nothing about what it writes', inText(RT, 'pub fn p(out: &mut Vec<u8>)\n    ensures { out.old ≡ specs.p out.old }\n{\n}\n')],
    ['L08', 'two tests, one of them on one line', countTests('#[test] fn a() {}\n#[test]\nfn b() {}') === 2 ? ['L08'] : []],
    ['L08', 'test TS în rattle/', inText('tools/foo-check.ts', 'export const x = 1;')],
    ['L09', 'verificare comentată', inText(RT, '#[test]\nfn t() { /* assert!(x); */ }\nfn other() { assert!(y); }')],
    ['L09', 'assert!(true)', inText(RT, '#[test]\nfn t() { assert!(true); }')],
    ['L10', 'ramură `.*`', simple('x-f.*has goals|.*')],
    ['L10', '`has goals` singur', simple('has goals')],
    ['L10', '`..*has goals`', simple('..*has goals')],
    ['L10', '`expected type` singur', simple('expected type')],
    ['L10', '`Guarantee`, a file name', simple('may_panic|Guarantee|its_claim')],
    ['L10', '`expected type` lângă o ramură bună', simple('CleanEof|expected type.*')],
    ['L10', 'mutație în specs/', simple('x-f.*has goals', 'b/rules/01-x/a/specs/X.antt')],
    ['L10', 'doar comentariu', simple('x-f.*has goals', undefined, '-// a\n+// b')],
    ['L10', 'pereche cu timeout', pair('timeout')],
    ['L10', 'pereche în alt loc', pair('AssertionError', 'c/tools/x.ts')],
    ['L11', 'proces în rattle/', inText('tools/bad.ts', "import { spawnSync } from 'node:child_process';")],
    ['L11', 'binar pornit din altă parte', consumer('../console/x.ts')],
    ['L11', 'binary started by the encoders', consumer('../console/rattle.ts')],
    ['L11', 'client fără --clearenv', client(CLIENT_OK.replace('--clearenv', ''))],
    ['L11', 'client cu String()', encoder('const t = String(value);')],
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
    ['Guarantee din core', guarantee(LIB, GUARANTEE)],
    ['Guarantee with another comment', guarantee(LIB, `-- why\n${GUARANTEE}`)],
    ['validations turned on', inText('.bazelrc', 'build --run_validations\nbuild --run_validations=true')],
    ['several-line contract', inText(RT, LONG)],
    ['several-line contract, new body', contract(LONG.replace('if x { a } else { b }', 'if !x { b } else { a }'), LONG)],
    ['contract about what is written', inText(RT, 'pub fn p(out: &mut Vec<u8>)\n    ensures { out.new ≡ out.old ++ [ 1 ] }\n{\n}\n')],
    ['same crate promises', contract(`//! Other words.\n#![targets("x")]\n#![total]\n${FN}`, `#![targets("x")]\n#![total]\n${FN}`)],
    ['a decoy in a string is not a function', functionsOf(FN + DECOY).length === 1 ? inText(RT, FN + DECOY) : ['L06']],
    ['code in a nested comment', functionsOf(`/* /* */ ${FN} */ ${FN}`).length === 1 ? inText(RT, `/* /* */ unsafe { } ${FN} */ ${FN}`) : ['L06']],
    ['specs of the wire crate', promising('wire.val result ≡ wire.list specs.f x')],
    ['specification first', promising('specs.f x ≡ result.now')],
    ['test on one line', inText(RT, '#[test] #[partial] fn t() { assert!(f(1) == 2); }')],
    ['encoder without conversions', encoder('const t = strings(value); // String(value)')],
    ['the transport and its worker', [...consumer('../console/rattle-transport.ts'), ...consumer('../console/rattle-worker.ts')]],
    ['mutation of a claim', simple('may_panic|its_claim')],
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
