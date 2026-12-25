// A small project that the judge accepts, for its own tests: each test changes one thing in it. It is only text that has the
// right form. Nothing here was proved, and nothing builds it.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { UnicornConfig } from '../config.ts';
import { domainsOf, generate as generateRouter } from '../gen-dispatch.ts';
import { generate as generateCodec, readSchema } from '../gen-wire.ts';
import { MANDATORY } from './build-lint.ts';
import { sourcesDigest, walk } from './repo.ts';
import { MANIFEST, REGISTRY, guaranteeOf, registryHead } from './rules.ts';

export const BINARY = 'demo_core';
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export const GUARANTEE = guaranteeOf(BINARY);
export const CORE_PROOFS = 'pub mod Guarantee\npub mod Invariants\n';
export const MAIN = `#![targets("x86_64-linux")]
#![never_panics]

mod respond;

use respond::respond;

fn main()
    always io { specs.Own specs.Serving io.log }
    ensures io { specs.Exits result io.new }
{
    loop { respond(&[]); }
}
`;
export const RC = `${MANDATORY.join('\n')}\n`;
export const ENV = `write_bazelrc() {
    cat <<RC
${RC}build --jobs=$jobs
RC
}
"$BAZEL" --nosystem_rc --nohome_rc --noworkspace_rc "--bazelrc=$controlled" "$@"
`;
export const crateBuild = (name: string, deps: string[] = []) => `load("@rattle//bazel:rules.bzl", "rattle_library", "rattle_test")

rattle_library(
    name = "${name}",
    proved = True,
    deps = [
${[...deps, '@rattle//library/std'].map((it) => `        "${it}",\n`).join('')}    ],
)

rattle_test(
    name = "${name}_test",
    size = "small",
    crate = ":${name}",
    proved = True,
)
`;
export const CORE_BUILD = `load("@rattle//bazel:rules.bzl", "rattle_binary")

rattle_binary(
    name = "${BINARY}",
    fallback = False,
    o3 = True,
    proved = True,
    whole_program = True,
    deps = [
        "//rules/01-demo/demo_model",
        "@rattle//library/std",
    ],
)
`;

export const TRANSPORT = `// The only place that starts the program.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SANDBOX = ['--unshare-all', '--clearenv', '--die-with-parent', '--new-session', '--perms', '0555', '--ro-bind-data', '3', '/app', '--', '/app'];
const digestOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export function verify(root: string): Buffer {
  const digest = readFileSync(openSync(join(root, 'core/manifest.sha256'), constants.O_NOFOLLOW), 'utf8').slice(0, 64);
  const bytes = readFileSync(openSync(join(root, 'bin', digest, '${BINARY}'), constants.O_NOFOLLOW));
  if (digestOf(bytes) !== digest) throw new Error('the binary does not have the digest in the manifest');
  return bytes;
}

export function call(root: string, request: Buffer) {
  const program = spawn('/usr/bin/bwrap', SANDBOX, { stdio: ['pipe', 'pipe', 'ignore', 'pipe'] });
  (program.stdio[3] as NodeJS.WritableStream).end(verify(root));
  program.stdin!.end(request);
  setTimeout(() => program.kill('SIGKILL'), 1000);
  return program.stdout!;
}
`;
export const ENCODER = `// Packs the requests and keeps the replies.
import { call } from './transport.ts';

const TOO_MANY = 1000;
let recent = new Map<string, readonly number[]>();
let older = new Map<string, readonly number[]>();

export function remember(key: string, reply: number[]): readonly number[] {
  if (recent.size >= TOO_MANY) [older, recent] = [recent, new Map()];
  const kept = Object.freeze([...reply]);
  recent.set(key, kept);
  return kept;
}
export const known = (key: string) => recent.get(key) ?? older.get(key);

export function u32(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) throw new TypeError(\`not a u32: \${String(value)}\`);
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value);
  return out;
}
export const warmRules = (root: string) => void call(root, u32(0));
export const decide = (root: string, value: number) => call(root, u32(value));
`;
export const STORE = `import type { DatabaseSync } from 'node:sqlite';
import { decide, warmRules } from './encoder.ts';

export function save(db: DatabaseSync, root: string, value: number) {
  // The program starts before the lock is taken.
  warmRules(root);
  db.exec('begin immediate');
  decide(root, value);
  db.exec('commit');
}
`;

const FN = (name: string, attributes = '') => `${attributes}pub fn ${name}(x: u8) -> u8
    requires { x < 9 }
    ensures {
        result ≡
            specs.${name} x
    }
{
    x
}
`;
const vector = (rule: string, value: unknown, expected: unknown) => `${JSON.stringify({ rule, input: { value }, expected })}\n`;

/** The files of the project, from the root of its repository. */
export const files = (): Record<string, string> => ({
  'package.json': '{\n  "name": "demo",\n  "scripts": { "check": "node --test" }\n}\n',
  'console/transport.ts': TRANSPORT,
  'console/encoder.ts': ENCODER,
  'console/store.ts': STORE,
  'console/transport.test.ts': `import '${'./transport.ts'}';\n// starts rattle/bin/${BINARY} in bwrap\n`,
  'scripts/check-pr.test.ts': "import 'node:test';\n",
  '.github/workflows/check.yml': 'on: pull_request\n',
  'rattle/run': '#!/usr/bin/env bash\nexec "tools/$1.sh"\n',
  'rattle/README.md': '# Demo\n',
  'rattle/.bazelrc': RC,
  'rattle/MODULE.bazel': 'bazel_dep(name = "rattle")\n',
  'rattle/tools/env.sh': ENV,
  'rattle/tools/gate.sh': `#!/usr/bin/env bash
# The delivery gate.
set -euo pipefail
source tools/env.sh
absent() { local rc=0; grep "$@" >&2 || rc=$?; [ "$rc" -eq 1 ]; }
changes=$(git status --porcelain --untracked-files=all)
[ -z "$changes" ] || exit 1
absent -n 'unproved' .bazelrc
if [ "\${1:-}" = --cold ]; then
    for step in RattleTheorem RattleContracts RattleTyping RattleVerdict; do grep -q "$step" exec.json; done
    absent '^RattleTake ' exec.json
fi
SHA=$(sha256sum "$SNAP" | cut -d' ' -f1)
set -o noclobber
next=core/manifest.sha256.next.$$
echo "$SHA  ${BINARY}" >"$next"
install -m 0555 "$SNAP" "bin/$SHA/${BINARY}"
mv -T "$next" core/manifest.sha256
`,
  'rattle/core/BUILD.bazel': CORE_BUILD,
  'rattle/core/src/main.rt': MAIN,
  'rattle/core/src/respond.rt': `#[total]\npub fn respond(body: &[u8]) -> Option<Vec<u8>>\n    ensures { result ≡ specs.respond body.now }\n{\n    None\n}\n`,
  'rattle/core/specs/Lib.antt': 'pub respond : List ℕ → Option (List ℕ)\nrespond _ = None\n',
  'rattle/core/proofs/Lib.antt': CORE_PROOFS,
  'rattle/core/proofs/Guarantee.antt': GUARANTEE,
  'rattle/core/proofs/Invariants.antt': 'pub nothing : ℕ\nnothing = 0\n',
  'rattle/core/tests/mutations/main.diff': '# expect: its_claim = refl|may_panic = false\n--- a/core/src/main.rt\n+++ b/core/src/main.rt\n@@ -2 +2 @@\n-#![never_panics]\n+\n',
  'rattle/core/tests/mutations/respond.diff': '# expect: `respond-respond` has goals\n--- a/core/src/respond.rt\n+++ b/core/src/respond.rt\n@@ -5 +5 @@\n-    None\n+    Some(Vec::new())\n',
  'rattle/rules/01-demo/demo_model/BUILD.bazel': crateBuild('demo_model'),
  'rattle/rules/01-demo/demo_model/src/lib.rt': `#![targets("x86_64-linux")]\n#![total]\n\nmod decision;\n#[cfg(test)]\nmod tests;\n\npub use decision::{decide, offer};\n`,
  'rattle/rules/01-demo/demo_model/src/decision.rt': `${FN('decide', '#[inline]\n')}\n${FN('offer')}`,
  'rattle/rules/01-demo/demo_model/src/tests.rt': 'use crate::decide;\n\n#[test]\n#[partial]\nfn decides() {\n    assert_eq!(decide(3), 3);\n}\n',
  'rattle/rules/01-demo/demo_model/specs/Lib.antt': 'pub decide : ℕ → ℕ\ndecide x = x\n\npub offer : ℕ → ℕ\noffer x = x\n',
  'rattle/rules/01-demo/demo_model/lemmas/Laws.antt': 'pub same : (x : ℕ) → decide x ≡ x\nsame _ = refl\n',
  'rattle/rules/01-demo/demo_model/proofs/Lib.antt': 'from Rattle.demo_model.specs.Lemmas.Laws use same\npub mod Impls\n',
  'rattle/rules/01-demo/demo_model/proofs/Impls.antt': 'pub checked : ℕ\nchecked = 1\n',
  'rattle/rules/01-demo/tests/vectors.jsonl': [0, 1, 2, { $bits: '7ff8000000000000' }].map((it) => vector('decide', it, it)).join('') + vector('offer', 4, 4),
  'rattle/rules/01-demo/tests/mutations/decide.diff': '# expect: `decision-decide` has goals\n--- a/rules/01-demo/demo_model/src/decision.rt\n+++ b/rules/01-demo/demo_model/src/decision.rt\n@@ -9 +9 @@\n-    x\n+    0\n',
  'rattle/rules/01-demo/tests/mutations/both.pair.diff': `# expect-killer: oracle
# expect-oracle: AssertionError.*: decide
--- a/rules/01-demo/demo_model/specs/Lib.antt
+++ b/rules/01-demo/demo_model/specs/Lib.antt
@@ -2 +2 @@
-decide x = x
+decide x = 0
--- a/rules/01-demo/demo_model/src/decision.rt
+++ b/rules/01-demo/demo_model/src/decision.rt
@@ -9 +9 @@
-    x
+    0
`,
});

export function write(repository: string, path: string, text: string) {
  mkdirSync(dirname(join(repository, path)), { recursive: true });
  writeFileSync(join(repository, path), text, { mode: /\.sh$|\/run$/.test(path) ? 0o755 : 0o644 });
}

/** The manifest and the register, as the gate would leave them for these sources. */
export function register(repository: string) {
  const root = join(repository, 'rattle');
  const digest = sha256('a binary');
  const rows = walk(root, '.').filter(({ path }) => /\/tests\/mutations\/[^/]+\.diff$/.test(path)).map(({ path }) =>
    `${path}\t${sha256(readFileSync(join(root, path), 'utf8'))}\t${path.endsWith('.pair.diff') ? 'oracle' : 'proof'}\tx\n`);
  write(root, MANIFEST, `${digest}  ${BINARY}\n`);
  write(root, REGISTRY, `${registryHead(sourcesDigest(root), digest)}\n# path\tsha256\tkiller\tpattern\n${rows.join('')}`);
}

export function writeProject(repository: string) {
  for (const [path, text] of Object.entries(files())) write(repository, path, text);
  register(repository);
}

/** The schema of a domain, and the crate that the real generator makes of it. `root` is rattle/. */
function generateDomain(root: string, name: string, maxBytes = 4) {
  const crate = `${name.slice(3)}_wire`;
  const schema = `${JSON.stringify({
    crate,
    types: [{ name: 'Row', struct: [{ name: 'id', type: 'u32' }, { name: 'text', type: 'bytes', max_bytes: maxBytes }] }],
    operations: [{ name: 'check', domain: Number(name.slice(0, 2)), op: 1, kind: 'n1', request: { type: 'Row' }, reply: { type: 'bool' } }],
  }, null, 2)}\n`;
  write(root, `rules/${name}/schema.json`, schema);
  for (const [path, text] of generateCodec(readSchema(schema))) write(root, `rules/${name}/${crate}/${path}`, text);
}
export const WIRE = 'rattle/rules/01-demo/demo_wire';
export const generateWire = (repository: string, maxBytes?: number) => generateDomain(join(repository, 'rattle'), '01-demo', maxBytes);

export const CONFIG: UnicornConfig = {
  kit: '2.0.0', binaryName: BINARY, wireCrate: 'unicorn_wire', wirePath: 'wire', header: 'v2-14', transport: 'sync-worker', sandbox: 'host-bwrap',
  consumerRoots: ['console'], rattleRevision: 'a'.repeat(40),
};
/** A domain as the scaffold leaves it, as far as the generators look at it. */
export function addGenerated(root: string, name: string) {
  generateDomain(root, name);
  const crate = `${name.slice(3)}_dispatch`;
  write(root, `rules/${name}/${crate}/BUILD.bazel`, crateBuild(crate));
}
export function writeRouter(root: string, config = CONFIG) {
  for (const [path, text] of generateRouter(domainsOf(root, config), config)) write(root, path, text);
}
/** rules/ and the router of a project where the generators wrote both. */
export function writeGenerated(root: string) {
  addGenerated(root, '01-alpha');
  writeRouter(root);
}

/** The small project with a generated codec, and the crate of primitives under it. */
export function writeWireProject(repository: string) {
  writeProject(repository);
  write(repository, 'rattle/wire/BUILD.bazel', crateBuild('unicorn_wire'));
  write(repository, 'rattle/wire/src/lib.rt', `#![targets("x86_64-linux")]\n#![total]\n\n${FN('first')}\n#[test]\nfn reads() {\n    assert_eq!(first(3), 3);\n}\n`);
  write(repository, 'rattle/wire/specs/Lib.antt', 'pub first : ℕ → ℕ\nfirst x = x\n');
  write(repository, 'rattle/wire/proofs/Lib.antt', 'pub nothing : ℕ\nnothing = 0\n');
  write(repository, 'rattle/wire/tests/mutations/first.diff', '# expect: `unicorn_wire-first` has goals\n--- a/wire/src/lib.rt\n+++ b/wire/src/lib.rt\n@@ -11 +11 @@\n-    x\n+    0\n');
  write(repository, 'rattle/core/BUILD.bazel', CORE_BUILD.replace('demo_model",\n', 'demo_model",\n        "//rules/01-demo/demo_wire",\n'));
  generateWire(repository);
  register(repository);
}
