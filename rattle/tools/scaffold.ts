#!/usr/bin/env node
// Starts a new project, or a new domain in one.
//   scaffold init --dir <rattle/> --binary <name> --wire-crate <name> --rattle-rev <40-hex-sha> [--wire-path wire]
//                 [--transport sync-worker|async-effect] [--sandbox host-bwrap|docker-seccomp] [--consumer-roots console]
//                 [--kit <kit>]
//   scaffold domain --root <rattle/> --id <NN> --name <slug> --kind <n1|n2> [--kit <kit>]
//
// `init` writes a whole v2-14 project: the config, MODULE.bazel with its lock, the wire crate and every kit file, through
// kit-sync. The directory has to be absent or empty. --consumer-roots takes a list with commas.
//
// `domain` writes rules/NN-<slug>/ from templates/<kind>/. From its schema.json gen-wire makes <slug>_wire, and gen-dispatch makes
// <slug>_dispatch and routes the domain in core/, so only <slug>_model is written by hand. NN is the domain byte of the header.
// A router written by hand, in a project with legacyDomains, stays as it is: the maintainer routes the domain there.
//
// Both work in a directory next to the target and move it into place at the end, so a refusal leaves nothing behind.
// --kit is where the templates and the wire crate come from, by default the directory above this one.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { CONFIG_FILE, denormalizeContent, loadConfig, normalizeContent, validateConfig, type UnicornConfig } from './config.ts';
import { regular, sync } from './kit-sync.ts';

const HERE = resolve(import.meta.dirname, '..');
/** A template has this ending, so that neither the linter nor Bazel takes it for a crate of the kit. */
const TEMPLATE = '.tmpl';

function refuse(message: string): never {
  throw new Error(message);
}

/** Refuses a path with a symlink anywhere on it. What does not exist yet has none. */
function withoutLinks(path: string): string {
  for (let at = path; ; at = dirname(at)) {
    if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) refuse(`${at} is a symlink`);
    if (at === dirname(at)) return path;
  }
}

/** The files under a directory, as sorted relative paths. A symlink is refused. */
function filesIn(dir: string): string[] {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) refuse(`${dir} is not a directory; --kit has to name a kit`);
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((it) => !it.isDirectory())
    .map((it) => (it.isFile() ? join(it.parentPath, it.name).slice(dir.length + 1) : refuse(`${join(it.parentPath, it.name)} is not a regular file`)))
    .sort();
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { flag: 'wx' });
}

/** Fills a new directory next to `target`, then moves it there in one step. */
function build(target: string, fill: (dir: string) => void): void {
  const next = `${target}.next.${process.pid}`;
  mkdirSync(dirname(target), { recursive: true });
  mkdirSync(next);
  try {
    fill(next);
    // Over an empty directory this succeeds, and over one that got a file in the meantime it fails.
    renameSync(next, target);
  } finally {
    rmSync(next, { recursive: true, force: true });
  }
}

// ---- init

/**
 * The Rust toolchain and the module versions that the pinned Rattle revision is tested with. templates/init/ has the lock
 * that Bazel writes for this text: replace it when you change a version here.
 */
const MODULE = `bazel_dep(name = "rattle")
bazel_dep(name = "rules_rust", version = "0.74.0")

# These hold what rules_rust loads to the versions that Rattle is tested with.
bazel_dep(name = "bazel_skylib", version = "1.9.0")
bazel_dep(name = "platforms", version = "1.1.0")
bazel_dep(name = "rules_shell", version = "0.8.0")

# The compiler that the rust-toolchain.toml of antt names.
rust = use_extension("@rules_rust//rust:extensions.bzl", "rust")
rust.toolchain(
    edition = "2024",
    # Bazel may pick gold, which the toolchain warns against.
    extra_exec_rustc_flags = ["-Clink-arg=-fuse-ld=bfd"],
    # antt overflows its stack if it isn't optimized, and its cache tells builds apart by their ids.
    extra_rustc_flags = [
        "-Copt-level=3",
        "-Clink-arg=-fuse-ld=bfd",
        "-Clink-arg=-Wl,--build-id=sha1",
    ],
    rustfmt_version = "nightly/2026-08-15",
    sha256s = {
        "2026-08-15/cargo-nightly-aarch64-unknown-linux-gnu.tar.gz": "645290692749fd9b09ea5c6be3075a30cca5bf3d215d5a970b7296437b1fd429",
        "2026-08-15/cargo-nightly-x86_64-unknown-linux-gnu.tar.gz": "a00f701da31271c4fd1e1f1beb4a5b1fce24d734a7533cefacb347772ccfcf40",
        "2026-08-15/clippy-nightly-aarch64-unknown-linux-gnu.tar.gz": "ce51f8595dd5c1d402d186584c2900931103d6e62368f0f8dfa9e2a0df6c815e",
        "2026-08-15/clippy-nightly-x86_64-unknown-linux-gnu.tar.gz": "6030fa0c01ab0f6eb45d3be500f1568cb7a59e22b4224421200a5768e2a9220d",
        "2026-08-15/llvm-tools-nightly-aarch64-unknown-linux-gnu.tar.gz": "cf71f7b0439fbc0a305107539e219205ab481f1924984f1d2338d79b095dc7e7",
        "2026-08-15/llvm-tools-nightly-x86_64-unknown-linux-gnu.tar.gz": "de1ee71ba3231e13685acab396cc74dfed4b7c56f57fc2181b2b072db8e5b66c",
        "2026-08-15/rust-std-nightly-aarch64-unknown-linux-gnu.tar.gz": "75bb229b7896438603e839d9b186cc341dfb54c4f587ffea94b7d5a63dcdf017",
        "2026-08-15/rust-std-nightly-x86_64-unknown-linux-gnu.tar.gz": "a35feec0624e680018e80408fd5dede4d434ba871b436cfe7a23dd6c7e36fbd0",
        "2026-08-15/rustc-nightly-aarch64-unknown-linux-gnu.tar.gz": "f9d1897643a7cf35925aaa13458d0aacf62860f67dadce2d606f2c771ecb5f8f",
        "2026-08-15/rustc-nightly-x86_64-unknown-linux-gnu.tar.gz": "c55dd47911d44fb0f14f4aafcbfed83489e6bb5ca3849adc9a1a8d6cadb2dca0",
        "2026-08-15/rustfmt-nightly-aarch64-unknown-linux-gnu.tar.gz": "e46cd8512528e4f30b6488e3f58bf2d77ae171cbcca319e52fe9a13bea09d301",
        "2026-08-15/rustfmt-nightly-x86_64-unknown-linux-gnu.tar.gz": "1a8b006754f0966fe3c7a7173f5a2ba599bf2886f3cf9110a4faf2c74302aa9f",
    },
    urls = ["https://static.rust-lang.org/dist/{}.tar.gz"],
    versions = ["nightly/2026-08-15"],
)
use_repo(rust, "rust_toolchains")

# rules_rust reads only the settings of the root module, so another root picks the compiler itself.
register_toolchains(
    "@rust_toolchains//:all",
    dev_dependency = True,
)
`;

/** The wire crate of the kit, under the name and at the path that the project gives it. */
function placeWire(kit: string, dir: string, config: UnicornConfig): void {
  for (const path of filesIn(join(kit, 'wire'))) {
    const neutral = readFileSync(join(kit, 'wire', path), 'utf8');
    const text = denormalizeContent(neutral, config);
    // A name like `codec` would merge with another word of the crate.
    if (normalizeContent(text, config) !== neutral) refuse(`--wire-crate or --binary collides with a name used in wire/${path}`);
    // The mutations name their files from the root of the project.
    write(join(dir, config.wirePath, path), path.endsWith('.diff') ? text.replace(/^(--- a|\+\+\+ b)\/wire\//gm, `$1/${config.wirePath}/`) : text);
  }
}

export function init(target: string, config: UnicornConfig, kit = HERE): void {
  const dir = withoutLinks(resolve(target));
  const found = lstatSync(dir, { throwIfNoEntry: false });
  if (found && !(found.isDirectory() && readdirSync(dir).length === 0)) refuse(`${dir} exists and is not an empty directory`);
  validateConfig(config);
  if (config.header !== 'v2-14') refuse('a new project starts on v2-14');
  build(dir, (next) => {
    write(join(next, CONFIG_FILE), `${JSON.stringify(config, null, 2)}\n`);
    write(join(next, 'MODULE.bazel'), MODULE);
    // Without it the first build would write one, and the next gate would refuse the untracked file.
    write(join(next, 'MODULE.bazel.lock'), readFileSync(join(kit, 'templates/init/MODULE.bazel.lock.tmpl'), 'utf8'));
    write(join(next, '.gitignore'), '.bazel/\nbin/\n');
    placeWire(kit, next, config);
    sync(kit, next);
  });
}

// ---- domain

/** Runs a generator of the project itself, the one that its gate will check the result with. */
function generate(root: string, tool: string, args: string[]): void {
  const done = spawnSync(process.execPath, [join(root, 'tools', tool), ...args], { encoding: 'utf8' });
  if (done.status !== 0) refuse(`${tool} failed:\n${done.error?.message ?? done.stderr}`);
}

export type Domain = { id: string; name: string; kind: string };

/** Writes the domain with its generated crates and says whether gen-dispatch routed it in core/. */
export function domain(target: string, { id, name, kind }: Domain, kit = HERE): { path: string; isRouted: boolean } {
  // The linter takes exactly two digits in the name of a domain.
  if (!/^\d{2}$/.test(id) || id === '00') refuse(`--id ${id}: a domain is a number from 01 to 99, with two digits; 00 is the core`);
  // Every crate of the domain starts with this name, and gen-wire refuses `a__b` and `a_`.
  if (!/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(name)) refuse(`--name ${name}: lowercase letters, digits and single underscores, starting with a letter`);
  if (kind !== 'n1' && kind !== 'n2') refuse(`--kind ${kind}: n1 is a pure decision, n2 is a step of a state machine`);
  const root = withoutLinks(resolve(target));
  const config = loadConfig(root);
  if (config.header !== 'v2-14') refuse(`${CONFIG_FILE}: the generators write v2-14 only, not ${config.header}`);

  const router = regular(root, 'core/src/respond.rt');
  if (typeof router === 'string' && router !== 'missing') refuse(`core/src/respond.rt: ${router}`);

  const rules = withoutLinks(join(root, 'rules'));
  const path = `rules/${id}-${name}`;
  for (const other of existsSync(rules) ? readdirSync(rules) : []) {
    if (Number(/^\d+/.exec(other)?.[0]) === Number(id)) refuse(`domain ${id} exists: rules/${other}`);
    // Bazel refuses two crates with the same name in one binary.
    if (other.replace(/^\d+-/, '') === name) refuse(`the name ${name} is taken: rules/${other}`);
  }
  const values: Record<string, string> = {
    NN: id, slug: name, domain: String(Number(id)), wire_crate: config.wireCrate, wire_label: `//${config.wirePath}:${config.wireCrate}`,
  };
  const render = (text: string) => text.replace(/\{\{(\w+)\}\}/g, (all, key) => values[key] ?? refuse(`unknown name in a template: ${all}`));
  const templates = withoutLinks(join(resolve(kit), 'templates', kind));
  const files = filesIn(templates).map((it) => (it.endsWith(TEMPLATE) ? it : refuse(`${join(templates, it)} does not end in ${TEMPLATE}`)));
  const crates = ['wire', 'dispatch', ...new Set(files.map((it) => /^\{\{slug\}\}_(\w+)\//.exec(it)?.[1]).filter((it) => it !== undefined))].map((it) => `${name}_${it}`);
  for (const crate of crates) if (crate === config.wireCrate || crate === config.binaryName) refuse(`--name ${name}: the project already has a crate ${crate}`);

  build(join(root, path), (next) => {
    for (const file of files) write(join(next, render(file.slice(0, -TEMPLATE.length))), render(readFileSync(join(templates, file), 'utf8')));
    generate(root, 'gen-wire.ts', ['--out', join(next, `${name}_wire`), join(next, 'schema.json')]);
  });
  const isByHand = Boolean(config.legacyDomains?.length) && typeof router !== 'string' && !router.includes('GENERATED BY unicorn gen-dispatch');
  try {
    generate(root, 'gen-dispatch.ts', ['--root', root, ...(isByHand ? ['--domain', `${id}-${name}`] : [])]);
  } catch (error) {
    rmSync(join(root, path), { recursive: true });
    throw error;
  }
  return { path, isRouted: !isByHand };
}

// ---- Command line

function main(): void {
  const [command, ...args] = process.argv.slice(2);
  const given = <const K extends string>(names: readonly K[], defaults: { readonly [key: string]: string }): Record<K, string> => {
    const { values } = parseArgs({ args, options: Object.fromEntries(names.map((name) => [name, { type: 'string' as const }])) });
    const missing = names.filter((name) => (values[name] ?? defaults[name]) === undefined);
    if (missing.length > 0) refuse(`missing: ${missing.map((name) => `--${name}`).join(', ')}`);
    return { ...defaults, ...values } as Record<K, string>;
  };
  if (command === 'init') {
    const it = given(['dir', 'binary', 'wire-crate', 'wire-path', 'transport', 'sandbox', 'consumer-roots', 'rattle-rev', 'kit'], {
      'wire-path': 'wire', transport: 'sync-worker', sandbox: 'host-bwrap', 'consumer-roots': 'console', kit: HERE,
    });
    const kit = resolve(it.kit);
    if (!existsSync(join(kit, 'VERSION'))) refuse(`${kit} is not a kit; name one with --kit`);
    init(it.dir, validateConfig({
      kit: readFileSync(join(kit, 'VERSION'), 'utf8').trim(), binaryName: it.binary, wireCrate: it['wire-crate'], wirePath: it['wire-path'],
      header: 'v2-14', transport: it.transport, sandbox: it.sandbox, consumerRoots: it['consumer-roots'].split(','), rattleRevision: it['rattle-rev'],
    }), kit);
    console.log(`scaffold: a new project in ${resolve(it.dir)}`);
  } else if (command === 'domain') {
    const it = given(['root', 'id', 'name', 'kind', 'kit'], { root: '.', kit: HERE });
    const { path, isRouted } = domain(it.root, it, it.kit);
    console.log(`scaffold: a new ${it.kind} domain in ${path}`);
    if (!isRouted) console.log('scaffold: this project has a router written by hand, so core/ does not reach the domain yet');
  } else {
    refuse('usage: scaffold init --dir <rattle/> --binary <name> --wire-crate <name> --rattle-rev <sha> [options]\n       scaffold domain [--root <rattle/>] --id <NN> --name <slug> --kind <n1|n2>');
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(`scaffold: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
