#!/usr/bin/env node
// The judge of a Rattle core. No dependencies, and under a second.
//   L00 everything read is in the closed subset of syntax        L07 each `pub fn` has an equation with specs/, and not an empty one
//   L01 nothing goes around the proofs; specs/ write the values  L08 one #[test] for each crate, 1000 lines at most
//   L02 Bazel's targets and options have exactly this form       L09 no test that checks nothing
//   L03 no axiom and no hole in a proof                          L10 honest mutations, for each file of rules
//   L04 #[partial] only on tests                                 L11 one place starts the binary, isolated and by its digest
//   L05 every crate reaches core, the guarantee is whole,        L12 mutations.tsv and the manifest belong to these sources
//       no link and no hidden directory                          L13 the files of the kit are those of unicorn.lock, and every
//   L06 an implementation keeps signatures, contracts and tests      domain and the router come from their generators
//
//   index.ts [--root <rattle/>] [--skip-registry] [--json]    1 when something is found, 2 when it cannot judge
//            [--manifest <path>]                              L12 with this file in place of core/manifest.sha256
//   index.ts --check-frame <before.rt> <after.rt>             L06 on two versions of a file
//   index.ts --check-mutation <diff> [--root <rattle/>]       L10 on one mutation, by its path from the root. Prints the pattern it
//                                                             accepted, the only one that tools/mutate.sh looks for
//   index.ts --sources [--root <rattle/>]                     the digest that L12 compares
//   index.ts --self                                           each rule refuses what it must and accepts what is right
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { regular } from '../kit-sync.ts';
import { lintRepo, projectOf, sourcesDigest, walk } from './repo.ts';
import { finder, lintFrame, lintMutation, type Finding } from './rules.ts';
import { selfTest } from './self.ts';

/** L10 on one mutation, and the pattern of its header. */
function checkMutation(root: string, rel: string): { found: Finding[]; pattern: string } {
  const { found, add } = finder(rel);
  const refused = (msg: string) => (add('L10', msg), { found, pattern: '' });
  if (!/^.+\/tests\/mutations\/[^/]+\.diff$/.test(rel) || rel.split('/').some((part) => ['', '.', '..'].includes(part))) {
    return refused('not the path of a mutation from the root: <domain>/tests/mutations/<name>.diff');
  }
  const data = regular(root, rel);
  if (typeof data === 'string') return refused(data);
  const text = data.toString('utf8');
  const header = rel.endsWith('.pair.diff') ? 'expect-oracle' : 'expect';
  const line = text.split('\n').find((it) => new RegExp(`^#[ \\t]*${header}:`).test(it)) ?? '';
  const pattern = line.slice(line.indexOf(':') + 1).trim();
  if (!pattern) return refused(`\`# ${header}:\` is missing or empty`);
  if (/[\p{Cc}\u2028\u2029]/u.test(pattern)) return refused(`the pattern of \`# ${header}:\` has a control character`);
  // Put first, so the pattern that is judged is the one that is printed, whatever else in the diff reads like a header.
  found.push(...lintMutation(rel, `# ${header}: ${pattern}\n${text}`));
  // Any error in a file prints its name, so the name alone does not say what failed.
  const names = ['core', 'rules', projectOf(root).wirePath].flatMap((dir) => walk(root, dir)).flatMap(({ path }) => path.split('/'));
  for (const branch of pattern.split('|').map((it) => it.trim().replaceAll('\\.', '.'))) {
    if (/^[\w.-]+$/.test(branch) && names.some((name) => name === branch || name.startsWith(`${branch}.`))) {
      add('L10', `a branch of \`# ${header}:\` is only the name of a file: ${branch}`);
    }
  }
  return { found, pattern };
}

function main(): number {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      root: { type: 'string' }, json: { type: 'boolean' }, self: { type: 'boolean' }, sources: { type: 'boolean' },
      'skip-registry': { type: 'boolean' }, 'check-frame': { type: 'boolean' }, manifest: { type: 'string' },
      'check-mutation': { type: 'string' },
    },
  });
  const manifest = values.manifest === undefined ? undefined : resolve(values.manifest);
  if (manifest && values['skip-registry']) throw new Error('--manifest is compared with the register, which --skip-registry leaves out');
  if (manifest && !lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) throw new Error(`--manifest: ${manifest} is not a file`);
  if (positionals.length !== (values['check-frame'] ? 2 : 0)) throw new Error('--check-frame takes two files, and nothing else takes any');
  if (values.self) return selfTest();
  const root = resolve(values.root ?? '.');
  let found: Finding[];
  if (values['check-frame']) {
    const [before, after] = positionals;
    found = lintFrame(after, readFileSync(before, 'utf8'), existsSync(after) ? readFileSync(after, 'utf8') : undefined);
  } else {
    // A wrong directory has nothing to find, which would read as a pass.
    if (!existsSync(join(root, 'core'))) throw new Error(`${root} has no core/`);
    if (values.sources) {
      console.log(sourcesDigest(root));
      return 0;
    }
    if (values['check-mutation'] !== undefined) {
      const { found: flaws, pattern } = checkMutation(root, values['check-mutation']);
      for (const { id, file, line, msg } of flaws) console.error(`${id} ${file}:${line} ${msg}`);
      if (!flaws.length) console.log(pattern);
      return flaws.length ? 1 : 0;
    }
    found = lintRepo(root, values['skip-registry'] ?? false, manifest);
  }
  if (values.json) console.log(JSON.stringify(found, null, 2));
  else for (const { id, file, line, msg } of found) console.log(`${id} ${file}:${line} ${msg}`);
  if (found.length) console.error(`lint: FAILED, ${found.length} findings`);
  else if (!values.json) console.log('lint: PASS');
  return found.length ? 1 : 0;
}

// `stripTypeScriptTypes`, under gen-wire, is still experimental and warns on every run.
process.removeAllListeners('warning');
try {
  process.exitCode = main();
} catch (error) {
  console.error(`lint: ${(error as Error).message}`);
  process.exitCode = 2;
}
