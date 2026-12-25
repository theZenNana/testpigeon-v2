// The rules on Bazel: BUILD.bazel, MODULE.bazel, .bazelrc and the script that writes the controlled one. And where a file may be.
import { lineAt, linesOf, withoutShellComments } from './lexer.ts';
import { parseBuild, type Target } from './parser.ts';
import { finder, lintEscapes, reading, type Finding, type Settings } from './rules.ts';

const MAX_CRATE_LINES = 1000;

/** The text of a Bazel file without its comments. Its strings stay, since they are the values. */
const withoutHash = (text: string) => text.replace(/"(?:\\.|[^"\\\n])*"|#[^\n]*/g, (it) => (it[0] === '#' ? ' '.repeat(it.length) : it));

const FLAGS: Record<string, Record<string, boolean>> = {
  rattle_library: { proved: true },
  rattle_test: { proved: true },
  rattle_binary: { proved: true, fallback: false, o3: true, whole_program: true },
};
const OTHERS: Record<string, string[]> = { rattle_library: ['name', 'deps', 'visibility'], rattle_test: ['name', 'crate', 'size', 'deps'], rattle_binary: ['name', 'deps'] };

/** L02 on one BUILD.bazel. An alias, a `**`, a `root =` or a new attribute is refused because it is not in this list. */
export function lintBuild(rel: string, text: string, { binary }: Settings): { found: Finding[]; targets: Target[] } {
  const { found, add } = finder(rel);
  found.push(...lintEscapes(rel, withoutHash(text), true));
  const targets = reading(text, () => parseBuild(text), (_, msg, line) => add('L02', msg, line)) ?? [];
  if (found.some(({ id }) => id === 'L02')) return { found, targets };
  for (const { rule, line, values } of targets) {
    for (const [flag, value] of Object.entries(FLAGS[rule])) {
      if (values.get(flag) !== value) add('L02', `${rule} without ${flag} = ${value ? 'True' : 'False'}`, line);
    }
    for (const key of values.keys()) if (!OTHERS[rule].includes(key) && !(key in FLAGS[rule])) add('L02', `${rule} has an attribute that is not allowed: ${key}`, line);
    const visibility = values.get('visibility');
    if (visibility !== undefined && `${visibility}` !== '//visibility:public') add('L02', `unknown visibility: ${visibility}`, line);
    for (const dep of Array.isArray(values.get('deps')) ? values.get('deps') as string[] : []) {
      if (!/^@rattle\/\/library\/\w+$|^\/\/[\w./-]+(?::\w+)?$/.test(dep)) add('L02', `unknown dependency: ${dep}`, line);
    }
  }
  const count = (rule: string) => targets.filter((it) => it.rule === rule);
  if (rel === 'core/BUILD.bazel') {
    if (targets.length !== 1 || count('rattle_binary')[0]?.values.get('name') !== binary) add('L02', `core has one target, the rattle_binary ${binary}`);
  } else {
    const [library] = count('rattle_library');
    const [test] = count('rattle_test');
    if (targets.length !== 2 || !library || !test) add('L02', 'a crate has one rattle_library and one rattle_test');
    else if (test.values.get('crate') !== `:${library.values.get('name')}`) add('L02', 'the rattle_test has to check the rattle_library of its crate', test.line);
  }
  return { found, targets };
}

export function lintModule(rel: string, text: string): Finding[] {
  const { found, add } = finder(rel);
  const clean = withoutHash(text);
  found.push(...lintEscapes(rel, clean, true));
  for (const { index } of clean.matchAll(/\b\w+_override\s*\(|\binclude\s*\(/g)) add('L02', 'MODULE.bazel does not change where a module comes from', lineAt(clean, index));
  return found;
}

export const MANDATORY = [
  'common --repository_disable_download',
  'build --incompatible_strict_action_env',
  'build --sandbox_default_allow_network=false',
  'build --@rules_rust//rust/toolchain/channel=nightly',
  'build --remote_download_outputs=all',
  'build --run_validations',
  'build --symlink_prefix=.bazel/',
  'test --test_output=errors',
  'test --flaky_test_attempts=1',
];

/** L02: .bazelrc has exactly the mandatory options. No import, since the file it names is not in Git. */
export function lintBazelrc(text: string): Finding[] {
  const { found, add } = finder('.bazelrc');
  const lines = linesOf(text).map((line) => line.trim());
  found.push(...lintEscapes('.bazelrc', linesOf(text).map((line) => line.replace(/^\s*#.*/, '')).join('\n'), true));
  lines.forEach((line, at) => {
    if (line && !line.startsWith('#') && !MANDATORY.includes(line)) add('L02', `not one of the mandatory options: ${line}`, at + 1);
    // Bazel joins such a line with the next one, even in a comment.
    if (line.endsWith('\\')) add('L02', 'a line that goes on hides the next one', at + 1);
  });
  for (const needed of MANDATORY) if (!lines.includes(needed)) add('L02', `missing: ${needed}`);
  return found;
}

const NO_RC = ['--nosystem_rc', '--nohome_rc', '--noworkspace_rc'];
/** L02: the scripts that start Bazel write every mandatory option and read no other bazelrc. `scripts` maps path to text. */
export function lintControlledRc(scripts: ReadonlyMap<string, string>): Finding[] {
  const code = [...scripts].map(([path, text]) => [path, withoutShellComments(text)] as const);
  const [file = 'tools/env.sh'] = code.find(([, text]) => text.includes('--repository_disable_download')) ?? code[0] ?? [];
  const { found, add } = finder(file);
  const all = code.map(([, text]) => text).join('\n');
  const lines = linesOf(all).map((line) => line.trim());
  for (const needed of MANDATORY) if (!lines.includes(needed)) add('L02', `the controlled bazelrc does not write: ${needed}`);
  for (const needed of NO_RC) if (!all.includes(needed)) add('L02', `Bazel starts without ${needed}`);
  for (const line of lines) if (/^(?:try-import\s|import\s+\S*(?:[/%]|bazelrc))/.test(line)) add('L02', `the controlled bazelrc takes in another file: ${line}`);
  return found;
}

const CRATE = (wirePath: string) => `(?:core|wire|${RegExp.escape(wirePath)}|rules/\\d{2}-[\\w-]+(?:/\\w+)?)`;

/** L05: where a file that Bazel or Rattle reads may be. A link or a hidden directory would escape the other rules. */
export function lintPlace(rel: string, isLink: boolean, { wirePath }: Settings): Finding[] {
  const { found, add } = finder(rel);
  if (isLink) add('L05', 'symbolic link');
  else if (/(?:^|\/)(?:bin|build|\.bazel)\//.test(rel)) add('L05', 'a directory for artifacts, below the root of rattle/');
  else if (rel.endsWith('.rs')) add('L01', 'a .rs file is in the Rust dialect');
  else if (/\.bzl$|(?:^|\/)(?:BUILD|WORKSPACE(?:\.\w+)?|REPO\.bazel|\.bazelignore|VENDOR\.bazel)$|[^/]\.bazelrc$|\/(?:\.bazelrc|MODULE\.bazel)$/.test(rel)) add('L02', 'a Bazel file that is not allowed');
  else if (/\.(?:axioms|unproved)$/.test(rel)) add('L01', 'an artifact of a build without proofs');
  else if (/\.(?:rt|antt)$|(?:^|\/)BUILD\.bazel$/.test(rel) &&
    !new RegExp(`^${CRATE(wirePath)}/(?:BUILD\\.bazel|src/[\\w/]+\\.rt|(?:specs|lemmas|proofs)/[\\w/]+\\.antt)$`).test(rel)) add('L05', 'not in a crate of core, wire or rules/NN-domain/');
  return found;
}

/** L05: `git archive` leaves out or rewrites a file with these attributes, so nobody would judge what is committed. */
export function lintAttributes(rel: string, text: string): Finding[] {
  const { found, add } = finder(rel);
  linesOf(text).forEach((line, at) => {
    if (/(?<![\w-])(?:export-ignore|export-subst|filter|ident|working-tree-encoding)\b/.test(line.replace(/^\s*#.*/, ''))) add('L05', 'an attribute that changes what is judged', at + 1);
  });
  return found;
}

/** L08. A crate has one native test, which checks that the proved machine code is the one that runs; core has none. */
export function lintCrateSize(crate: string, lines: number, tests: number): Finding[] {
  const { found, add } = finder(crate);
  if (lines > MAX_CRATE_LINES) add('L08', `${lines} lines in src/, over ${MAX_CRATE_LINES}; split the crate`);
  const wanted = crate === 'core' ? 0 : 1;
  if (tests !== wanted) add('L08', `${tests} functions with #[test] instead of ${wanted}`);
  return found;
}
