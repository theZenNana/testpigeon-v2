// The rules over a whole tree: what is read, in which directories, and what one file asks of another.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, normalize } from 'node:path';
import { CONFIG_FILE, holdsWire, loadConfig, type UnicornConfig } from '../config.ts';
import { checkCrate, checkRouter, isRouterGenerated, readDomain } from '../gen-dispatch.ts';
import { drift, generate, readSchema } from '../gen-wire.ts';
import { check as checkLock, regular } from '../kit-sync.ts';
import { lintAttributes, lintBazelrc, lintBuild, lintControlledRc, lintCrateSize, lintModule, lintPlace } from './build-lint.ts';
import { linesOf, withoutTsComments } from './lexer.ts';
import { isTest, parseBuild, parseRattle, type Target } from './parser.ts';
import {
  MANIFEST, REGISTRY, importsLemma, isGenerated, isSource, isTestFile, lintConsumer, lintEncoders, lintExports, lintGenerator, lintGuarantee, lintMutation,
  lintProof, lintRattle, lintRegistry, lintTransport, packsNumbers, startsSandbox, touchedBy, type Finding, type Mutant, type Settings,
} from './rules.ts';

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const CODE = /\.[cm]?[jt]sx?$/;
/** Directories of a consumer that are never its sources. */
const NOT_SOURCE = /(?:^|\/)(?:node_modules|dist|\.output)$/;
/** The kit's own directories. unicorn.lock pins every file in them, so L13 judges them and the other rules do not. */
const KIT_TREE = /^(?:conformance|sandbox|schemas|tools|transports)\//;

export type Entry = { path: string; isLink: boolean };
/** Every file under a directory, as paths from `root`. A link is given back and never followed. */
export function walk(root: string, dir: string, skip: (path: string) => boolean = () => false): Entry[] {
  if (!existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = dir === '.' ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) return skip(path) ? [] : walk(root, path, skip);
    return [{ path, isLink: entry.isSymbolicLink() }];
  });
}

const readIn = (root: string) => (rel: string) => readFileSync(join(root, rel), 'utf8');
const isFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
function tryOr<T>(work: () => T, other: T): T {
  try { return work(); } catch { return other; }
}

export type Project = Settings & { hasConfig: boolean; isKit: boolean };
/** Its names come from unicorn.config.json, and only a tree without one is asked what they are. */
export function projectOf(root: string): Project {
  if (existsSync(join(root, CONFIG_FILE))) {
    const { binaryName, wirePath } = loadConfig(root);
    return { binary: binaryName, wirePath, hasConfig: true, isKit: false };
  }
  // A BUILD.bazel that cannot be read is refused by its own rule.
  const binary = tryOr(() => parseBuild(readIn(root)('core/BUILD.bazel')).find(({ rule }) => rule === 'rattle_binary')?.values.get('name'), undefined);
  const isKit = isFile(join(root, 'VERSION')) && isFile(join(root, 'tools/lint/index.ts'));
  return { binary: typeof binary === 'string' ? binary : 'core', wirePath: 'wire', hasConfig: false, isKit };
}

/** The digest of the sources, from their bytes on disk. Git's index does not see a change that was not added, and the commit
 * that check-pr judges is extracted without an index. */
export function sourcesDigest(root: string, { wirePath } = projectOf(root)): string {
  const roots = new Set(['core', 'wire', 'rules', ...(wirePath.startsWith('rules/') ? [] : [wirePath])]);
  const paths = [...roots].flatMap((dir) => walk(root, dir)).filter(({ isLink }) => !isLink).map(({ path }) => path).filter(isSource).toSorted();
  return sha256(paths.map((path) => `${sha256(readFileSync(join(root, path)))}  ${path}\n`).join(''));
}

// ---- The repository around rattle/. Its paths start at the directory above.

const aroundOf = (root: string) => walk(dirname(root), '.', (path) => NOT_SOURCE.test(path) || (!path.includes('/') && (path.startsWith('.') || path === basename(root))));
/** The text of each file of code there, by its path. With a config, only of those in consumerRoots. A config that is missing or
 * cannot be read narrows nothing. */
export function codeAround(root: string, around = aroundOf(root)): Map<string, string> {
  const roots = tryOr(() => loadConfig(root).consumerRoots, undefined);
  const isConsumer = (path: string) => !roots || roots.some((it) => path.startsWith(`${it}/`));
  return new Map(around.filter(({ path, isLink }) => !isLink && CODE.test(path) && isConsumer(path)).map(({ path }) => [path, readIn(dirname(root))(path)]));
}

const importsOf = (path: string, text: string) =>
  // A type does not run.
  [...text.replace(/^(?:import|export)\s+type\b[^;'"]*['"][^'"]*['"]/gm, '').matchAll(/(?:\bfrom|\bimport|\bimport\s*\(|\bURL\s*\()\s*['"](\.[^'"]+)['"]/g)].map((it) => normalize(join(dirname(path), it[1])));

/** The files that start the binary: those with the sandbox in the directory that also reads the manifest, and what they import.
 * Sandbox code anywhere else is a second way to start it. */
export function transportOf(code: ReadonlyMap<string, string>): string[] {
  const starts = [...code].filter(([path, text]) => !isTestFile(path) && /bwrap|--unshare-all/.test(text) && startsSandbox(withoutTsComments(text)));
  const home = starts.find(([, text]) => text.includes(MANIFEST)) ?? starts[0];
  if (!home) return [];
  const found = new Set(starts.map(([path]) => path).filter((path) => dirname(path) === dirname(home[0])));
  for (const path of found) for (const next of importsOf(path, code.get(path)!)) if (code.has(next) && !isTestFile(next)) found.add(next);
  return [...found].toSorted();
}

/** The code next to the transport that uses it and writes the bytes of a request. */
export const encodersOf = (code: ReadonlyMap<string, string>, transport: readonly string[]) =>
  [...code].filter(([path, text]) => !isTestFile(path) && !transport.includes(path) && packsNumbers(text) && transport.some((it) => dirname(it) === dirname(path)) &&
    importsOf(path, text).some((it) => transport.includes(it))).map(([path]) => path);

/** The package.json closest above a file of the repository. */
export function packageOf(repository: string, path: string): string | undefined {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    const rel = normalize(join(dir, 'package.json'));
    if (isFile(join(repository, rel))) return rel;
    if (dir === '.') return undefined;
  }
}

function lintAround(root: string, { binary, hasConfig }: Project, manifestPath: string): Finding[] {
  const repository = dirname(root);
  const read = readIn(repository);
  const around = aroundOf(root);
  const code = codeAround(root, around);
  const transport = transportOf(code);
  const found: Finding[] = around.filter(({ path, isLink }) => isLink && !NOT_SOURCE.test(path)).map(({ path }) => ({ id: 'L05', file: path, line: 1, msg: 'symbolic link' }));
  for (const [path, text] of code) if (!transport.includes(path) && !isTestFile(path)) found.push(...lintConsumer(path, text, binary));
  if (transport.length) found.push(...lintTransport(new Map(transport.map((path) => [path, code.get(path)!]))));
  // The transport of the kit is in rattle/, where unicorn.lock pins it.
  else if (!(hasConfig && existsSync(join(root, 'transports'))) && isFile(manifestPath)) {
    found.push({ id: 'L11', file: `${basename(root)}/${MANIFEST}`, line: 1, msg: 'no transport starts this binary in the sandbox' });
  }
  found.push(...lintEncoders(new Map([...transport, ...encodersOf(code, transport)].map((path) => [path, code.get(path)!]))));
  const starters = transport.filter((path) => startsSandbox(withoutTsComments(code.get(path)!)));
  for (const manifest of new Set(starters.map((path) => packageOf(repository, path)))) {
    // Others import from a package only what it exports. Nothing imports the package at the root.
    if (manifest && manifest !== 'package.json') found.push(...lintExports(manifest, read(manifest), starters.map((path) => path.slice(dirname(manifest).length + 1))));
  }
  for (const { path, isLink } of around) if (!isLink && basename(path) === '.gitattributes') found.push(...lintAttributes(path, read(path)));
  return found.map((it) => ({ ...it, file: `../${it.file}` }));
}

// ---- Crates and mutations

function lintCrates(files: readonly string[], targets: ReadonlyMap<string, Target[]>, mutations: readonly string[], read: (rel: string) => string): Finding[] {
  const found: Finding[] = [];
  const add = (id: string, file: string, msg: string) => void found.push({ id, file, line: 1, msg });
  const linked = new Set<string>();
  const follow = (dir: string) => {
    for (const dep of (targets.get(dir) ?? []).flatMap(({ values }) => (values.get('deps') ?? []) as string[])) {
      const next = /^\/\/([^:]+)/.exec(dep)?.[1];
      if (!next || linked.has(next)) continue;
      if (!targets.has(next)) add('L05', `${dir}/BUILD.bazel`, `unknown dependency: ${dep}`);
      linked.add(next);
      follow(next);
    }
  };
  follow('core');
  const mutated = new Set(mutations.filter((rel) => !rel.endsWith('.pair.diff')).flatMap((rel) => touchedBy(read(rel))).map((path) => path.slice(2)));
  for (const crate of targets.keys()) {
    if (crate !== 'core' && !linked.has(crate)) add('L05', crate, 'does not reach core, so it is not in the binary');
    if (!files.includes(`${crate}/specs/Lib.antt`)) add('L05', crate, 'no specs/Lib.antt');
    const proofs = `${crate}/proofs/Lib.antt`;
    for (const lemma of files.filter((rel) => rel.startsWith(`${crate}/lemmas/`))) {
      const name = basename(lemma, '.antt');
      // A file that cannot be read is refused by its own rule, here and below.
      if (!files.includes(proofs) || !tryOr(() => importsLemma(read(proofs), name), true)) add('L05', crate, `proofs/Lib.antt does not import lemmas/${name}, so nothing checks it`);
    }
    const sources = files.filter((rel) => rel.startsWith(`${crate}/src/`) && rel.endsWith('.rt'));
    const texts = sources.map(read);
    const tests = texts.reduce((sum, text) => sum + tryOr(() => parseRattle(text).functions.filter(isTest).length, 0), 0);
    // Generated codec files (`gen-wire`) scale linearly with operation count (24 ops > 3000 lines) and cannot be split across
    // multiple crates because L13 requires one `*_wire` per domain. Count only hand-written lines against the 1000-line limit.
    const ownLines = sources.reduce((sum, rel, at) => sum + (isGenerated(rel, texts[at]) ? 0 : linesOf(texts[at]).length - 1), 0);
    found.push(...lintCrateSize(crate, ownLines, tests));
    const lib = `${crate}/src/lib.rt`;
    if (crate !== 'core' && !(files.includes(lib) && tryOr(() => parseRattle(read(lib)).attributes.includes('#![total]'), true))) add('L05', lib, 'no `#![total]`');
    const own = sources.filter((rel, at) => !isGenerated(rel, texts[at]));
    if ((own.length || !sources.length) && !sources.some((rel) => mutated.has(rel))) add('L10', crate, 'a crate without a simple mutation');
    for (const rel of own) if (!/\/(?:lib|tests)\.rt$/.test(rel) && !mutated.has(rel)) add('L10', rel, 'a file of rules without a simple mutation');
  }
  return found;
}

function lintMutations(root: string, mutations: readonly string[], project: Project, skipRegistry: boolean, manifestPath: string): Finding[] {
  const read = readIn(root);
  const mutants = new Map<string, Mutant>();
  const seen = new Map<string, string>();
  const found: Finding[] = [];
  for (const rel of mutations) {
    const text = read(rel);
    const sha = sha256(text);
    if (seen.has(sha)) found.push({ id: 'L10', file: rel, line: 1, msg: `the same mutation as ${seen.get(sha)}` });
    seen.set(sha, rel);
    mutants.set(rel, { sha, pair: rel.endsWith('.pair.diff') });
    found.push(...lintMutation(rel, text));
  }
  if (skipRegistry) return found;
  const readOr = (path: string) => (isFile(path) ? readFileSync(path, 'utf8') : undefined);
  return [...found, ...lintRegistry(mutants, { registry: readOr(join(root, REGISTRY)), manifest: readOr(manifestPath), sources: sourcesDigest(root, project), binary: project.binary })];
}

// ---- What gen-wire and gen-dispatch write

/** The directories of the domains, by name. A link in their place is refused by L05. */
export const domainDirs = (root: string, at: Pick<UnicornConfig, 'wirePath'>): string[] =>
  !lstatSync(join(root, 'rules'), { throwIfNoEntry: false })?.isDirectory() ? [] :
    readdirSync(join(root, 'rules'), { withFileTypes: true }).filter((it) => it.isDirectory() && !holdsWire(it.name, at)).map(({ name }) => name).toSorted();

/** Why the `*_wire` crate of a domain is not, byte for byte, what gen-wire writes from the schema.json next to it. A domain with
 * neither a schema nor a generated file has nothing to compare. `root` is a real path, since gen-wire refuses a link above it. */
export function wireDrift(root: string, name: string): string[] {
  const dir = `rules/${name}`;
  const path = `${dir}/schema.json`;
  const entries = readdirSync(join(root, dir), { withFileTypes: true });
  const wires = entries.filter((it) => it.name.endsWith('_wire'));
  const text = regular(root, path);
  if (text === 'missing') {
    // Without its schema a generated crate could be edited freely.
    const made = wires.filter((it) => it.isDirectory()).flatMap((it) => walk(root, `${dir}/${it.name}`))
      .find((it) => !it.isLink && readIn(root)(it.path).includes('GENERATED BY unicorn gen-wire'));
    return made ? [`${made.path} is generated, but ${path} is missing`] : [];
  }
  if (typeof text === 'string') return [`${path}: ${text}`];
  if (wires.length !== 1) return [`${path} needs exactly one *_wire crate next to it, found ${wires.length}`];
  try {
    const schema = readSchema(text.toString('utf8'));
    const wire = `${dir}/${wires[0].name}`;
    if (schema.crate !== wires[0].name) return [`${path} names the crate ${schema.crate}, but next to it is ${wires[0].name}`];
    return drift(join(root, wire), generate(schema)).map((it) => `${wire} is not what gen-wire writes from its schema.json: ${it}`);
  } catch (error) {
    return [`${path}: ${(error as Error).message}`];
  }
}

/** The `*_wire` libraries in rules/ that are not the generated crate of their domain, whatever their directory is called. */
function strayWires(root: string, { wirePath, legacyDomains = [] }: UnicornConfig): Finding[] {
  return walk(root, 'rules').filter(({ path, isLink }) => !isLink && basename(path) === 'BUILD.bazel').flatMap(({ path }) => {
    const dir = dirname(path);
    const domain = dir.split('/')[1] ?? '';
    if (dir === wirePath || legacyDomains.includes(domain)) return [];
    const schema = regular(root, `rules/${domain}/schema.json`);
    const crate = typeof schema === 'string' ? undefined : tryOr(() => readSchema(schema.toString('utf8')).crate, undefined);
    // A BUILD.bazel that cannot be read is refused by its own rule.
    return tryOr(() => parseBuild(readIn(root)(path)), []).filter(({ rule, values }) => {
      const name = `${values.get('name')}`;
      return rule === 'rattle_library' && name.endsWith('_wire') && !(name === crate && dir === `rules/${domain}/${name}`);
    }).map(({ line }) => ({ id: 'L13', file: path, line, msg: '*_wire library target must live in its generated crate directory matching schema.json' }));
  });
}

/** Any file under rules/ that carries the gen-dispatch banner outside the domain's declared generated *_dispatch crate. */
function strayDispatchBanners(root: string, { wirePath }: UnicornConfig): Finding[] {
  const read = readIn(root);
  const found: Finding[] = [];
  for (const { path, isLink } of walk(root, 'rules')) {
    if (isLink || !(path.endsWith('.rt') || path.endsWith('.antt') || basename(path) === 'BUILD.bazel')) continue;
    const parts = path.split('/');
    if (parts.length < 4) continue;
    const dir = `${parts[0]}/${parts[1]}`;
    const crate = parts[2];
    if (`${dir}/${crate}` === wirePath || dir === wirePath) continue;
    if (!read(path).includes('GENERATED BY unicorn gen-dispatch')) continue;
    const schema = regular(root, `${dir}/schema.json`);
    const parsed = typeof schema === 'string' ? undefined : tryOr(() => readSchema(schema.toString('utf8')), undefined);
    const expected = parsed ? parsed.crate.replace(/_wire$/, '_dispatch') : undefined;
    if (parsed?.model !== undefined && crate === expected) continue;
    // checkCrate already reports the domain's canonical *_dispatch crate when schema.json has no "model".
    if (parsed !== undefined && crate === expected) continue;
    found.push({ id: 'L13', file: path, line: 1, msg: 'generated dispatch banner is only allowed in the domain *_dispatch crate declared with "model" in schema.json' });
  }
  return found;
}

/** L13 on the domains and the router: none is written by hand, except a domain that the maintainer put in legacyDomains. */
export function lintGenerated(at: string, config: UnicornConfig): Finding[] {
  const root = realpathSync(at);
  const found = [...strayWires(root, config), ...strayDispatchBanners(root, config)];
  const add = (file: string, msg: string) => void found.push({ id: 'L13', file, line: 1, msg });
  const legacy = config.legacyDomains ?? [];
  const names = domainDirs(root, config);
  for (const name of legacy) {
    if (!names.includes(name)) add(CONFIG_FILE, `legacyDomains entry does not exist under rules/: ${name}`);
    // An empty directory would reserve the name for a new domain by hand.
    else if (!walk(root, `rules/${name}`).some(({ path, isLink }) => !isLink && /^rules\/[^/]+\/(?:[^/]+\/)?BUILD\.bazel$/.test(path))) {
      add(CONFIG_FILE, `legacyDomains entry has no crate (BUILD.bazel) under rules/: ${name}`);
    }
  }
  for (const name of names) {
    const dir = `rules/${name}`;
    const twin = names.find((it) => it < name && parseInt(it, 10) === parseInt(name, 10));
    if (twin) add(dir, `its number is already taken by rules/${twin}`);
    for (const msg of wireDrift(root, name)) add(dir, msg);
    const text = regular(root, `${dir}/schema.json`);
    if (text === 'missing') {
      if (!legacy.includes(name)) add(dir, 'domain without schema.json; new domains must use scaffold + gen-wire + gen-dispatch');
      continue;
    }
    try {
      for (const msg of checkCrate(root, readDomain(root, name, config), config)) add(dir, msg);
    } catch (error) {
      // The router by hand of an old domain may call any crate of it, unless its schema names a model.
      if (!legacy.includes(name) || tryOr(() => readSchema(`${text}`).model, undefined) !== undefined) add(dir, (error as Error).message);
    }
  }
  if ((config.header === 'v2-14' && !legacy.length) || isRouterGenerated(root)) {
    try {
      for (const msg of checkRouter(root, config)) add('core', `the router is not what gen-dispatch writes: ${msg}`);
    } catch (error) {
      add('core', `gen-dispatch cannot write the router: ${(error as Error).message}`);
    }
  }
  return found;
}

/** `manifestPath` is a manifest to judge as if it were already published. */
export function lintRepo(root: string, skipRegistry: boolean, manifestPath = join(root, MANIFEST)): Finding[] {
  let project: Project;
  try {
    project = projectOf(root);
  } catch (error) {
    return [{ id: 'L00', file: CONFIG_FILE, line: 1, msg: (error as Error).message }];
  }
  const { hasConfig, isKit } = project;
  const read = readIn(root);
  const found: Finding[] = [];
  // Only these, at the root, are built and not in Git. A name skipped at any depth would hide a crate.
  const entries = walk(root, '.', (path) => ['bin', '.bazel', '.git'].includes(path));
  for (const { path, isLink } of entries) found.push(...lintPlace(path, isLink, project));
  const files = entries.filter(({ isLink }) => !isLink).map(({ path }) => path).toSorted();
  const targets = new Map<string, Target[]>();
  for (const rel of files) {
    if (rel.endsWith('.rt')) found.push(...lintRattle(rel, read(rel)));
    else if (rel.endsWith('.antt')) found.push(...lintProof(rel, read(rel)));
    else if (rel.endsWith('/BUILD.bazel')) {
      const build = lintBuild(rel, read(rel), project);
      found.push(...build.found);
      targets.set(dirname(rel), build.targets);
    } else if (rel === 'MODULE.bazel') found.push(...lintModule(rel, read(rel)));
    else if (basename(rel) === '.gitattributes') found.push(...lintAttributes(rel, read(rel)));
    // A linter from before the kit names what it forbids.
    else if (CODE.test(rel) && !((isKit || hasConfig) && KIT_TREE.test(rel)) && !/^tools\/lint(?:-\w+)?\.ts$/.test(rel)) {
      found.push(...lintGenerator(rel, read(rel), project.binary));
    }
  }
  for (const needed of ['core/BUILD.bazel', 'core/proofs/Lib.antt', 'core/proofs/Guarantee.antt', 'core/src/main.rt', '.bazelrc']) {
    if (!files.includes(needed)) found.push({ id: 'L05', file: needed, line: 1, msg: 'is missing' });
  }
  const readOr = (rel: string) => (files.includes(rel) ? read(rel) : '');
  found.push(...lintBazelrc(readOr('.bazelrc')));
  found.push(...lintControlledRc(new Map(['tools/env.sh', 'tools/b', 'tools/gate.sh'].filter((rel) => files.includes(rel)).map((rel) => [rel, read(rel)]))));
  found.push(...lintGuarantee(readOr('core/proofs/Lib.antt'), readOr('core/proofs/Guarantee.antt'), readOr('core/src/main.rt'), project.binary));
  const mutations = files.filter((rel) => /\/tests\/mutations\/[^/]+\.diff$/.test(rel));
  found.push(...lintCrates(files, targets, mutations, read), ...lintMutations(root, mutations, project, skipRegistry, manifestPath));
  // The kit is a repository of its own. What is above it belongs to nobody here.
  if (!isKit) found.push(...lintAround(root, project, manifestPath));
  if (hasConfig) found.push(...checkLock(root).map((msg) => ({ id: 'L13', file: 'unicorn.lock', line: 1, msg })), ...lintGenerated(root, loadConfig(root)));
  // Two rules may say the same of one line.
  return [...new Map(found.map((it) => [`${it.id} ${it.file}:${it.line} ${it.msg}`, it])).values()];
}
