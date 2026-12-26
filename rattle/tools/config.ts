// The project config (`rattle/unicorn.config.json`) and the mapping between the neutral kit names and the project names.
//   config.ts --env <rattle/>    the validated config as shell assignments, for tools/env.sh. 2 when it is refused
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import schema from '../schemas/unicorn.config.schema.json' with { type: 'json' };

export const CONFIG_FILE = 'unicorn.config.json';

export type UnicornConfig = {
  kit: string;
  binaryName: string;
  wireCrate: string;
  wirePath: string;
  header: 'v2-14' | 'legacy-13';
  transport: 'sync-worker' | 'async-effect';
  sandbox: 'host-bwrap' | 'docker-seccomp';
  consumerRoots: string[];
  rattleRevision: string;
  legacyDomains?: readonly string[];
  projectName?: string;
  bazelJobs?: number;
};

type Names = Pick<UnicornConfig, 'binaryName' | 'wireCrate' | 'wirePath'>;

/** The names that make the kit valid and readable as it is. */
export const NEUTRAL: Names = { binaryName: 'unicorn_core', wireCrate: 'unicorn_wire', wirePath: 'wire' };

// Owned by the kit or by the build. A wire crate placed there would overlap with their files.
const RESERVED = ['core', 'tools', 'schemas', 'transports', 'sandbox', 'conformance', 'bin', 'build'];

type Schema = {
  type: string;
  properties?: Record<string, Schema>;
  required?: string[];
  pattern?: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  minItems?: number;
  items?: Schema;
};

/** Only the subset that our schema uses. Objects are always closed, and lists never repeat an item. */
function problems(value: unknown, rule: Schema, at: string): string[] {
  if (rule.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return [`${at}: not an object`];
    const own = rule.properties ?? {};
    return [
      ...Object.keys(value).filter((key) => !Object.hasOwn(own, key)).map((key) => `${at}.${key}: unknown field`),
      ...(rule.required ?? []).filter((key) => !Object.hasOwn(value, key)).map((key) => `${at}.${key}: missing`),
      ...Object.entries(own).flatMap(([key, inner]) =>
        Object.hasOwn(value, key) ? problems((value as Record<string, unknown>)[key], inner, `${at}.${key}`) : [],
      ),
    ];
  }
  if (rule.type === 'array') {
    const { minItems = 0 } = rule;
    if (!Array.isArray(value) || value.length < minItems) return [`${at}: not a list${minItems ? ` with at least ${minItems} item` : ''}`];
    const twice = new Set(value).size === value.length ? [] : [`${at}: repeated items`];
    return [...twice, ...value.flatMap((item, i) => problems(item, rule.items as Schema, `${at}[${i}]`))];
  }
  if (rule.type === 'integer') {
    const { minimum = -Infinity, maximum = Infinity } = rule;
    const inside = Number.isSafeInteger(value) && (value as number) >= minimum && (value as number) <= maximum;
    return inside ? [] : [`${at}: not an integer from ${minimum} to ${maximum}`];
  }
  if (rule.type !== 'string') throw new Error(`schema: unsupported type ${rule.type} at ${at}`);
  if (typeof value !== 'string') return [`${at}: not a string`];
  if (rule.enum && !rule.enum.includes(value)) return [`${at}: ${JSON.stringify(value)} is not one of ${rule.enum.join(', ')}`];
  if (rule.pattern && !new RegExp(rule.pattern).test(value)) return [`${at}: ${JSON.stringify(value)} does not match ${rule.pattern}`];
  return [];
}

/** Whether `rules/<name>` is, or has inside it, the crate of primitives. Such a directory is not a domain. */
export const holdsWire = (name: string, { wirePath }: Pick<UnicornConfig, 'wirePath'>) => `${wirePath}/`.startsWith(`rules/${name}/`);

/** Returns the config, with the defaults of transport and sandbox, or throws, listing every problem at once. */
export function validateConfig(raw: unknown): UnicornConfig {
  const found = problems(raw, schema as Schema, 'config');
  if (found.length === 0) {
    const config = raw as UnicornConfig;
    if (config.binaryName === config.wireCrate) found.push('config: binaryName and wireCrate are the same name');
    if (RESERVED.includes(config.wirePath.split('/')[0])) found.push(`config.wirePath: ${config.wirePath} is inside a reserved directory`);
    const numbers = new Map<string, string>();
    for (const name of config.legacyDomains ?? []) {
      const number = name.slice(0, 2);
      if (numbers.has(number)) found.push(`config.legacyDomains: ${numbers.get(number)} and ${name} have the same number`);
      numbers.set(number, name);
      if (holdsWire(name, config)) found.push(`config.legacyDomains: ${name} is the directory of wirePath, not a domain`);
    }
  }
  if (found.length > 0) throw new Error(`${CONFIG_FILE} refused:\n  ${found.join('\n  ')}`);
  const defaults: Pick<UnicornConfig, 'transport' | 'sandbox'> = { transport: 'sync-worker', sandbox: 'host-bwrap' };
  return { ...defaults, ...(raw as UnicornConfig) };
}

export function loadConfig(rattleDir: string): UnicornConfig {
  const path = join(rattleDir, CONFIG_FILE);
  if (!lstatSync(path).isFile()) throw new Error(`${path}: not a regular file`);
  return validateConfig(JSON.parse(readFileSync(path, 'utf8')));
}

const label = (names: Names) => `//${names.wirePath}:${names.wireCrate}`;

// A single pass over whole names: `x_core` leaves `x_core_test` alone, and a name just written is never replaced again.
function rename(text: string, from: Names, to: Names): string {
  const pairs = new Map([[label(from), label(to)], [from.binaryName, to.binaryName], [from.wireCrate, to.wireCrate]]);
  const names = [...pairs.keys()].map((name) => RegExp.escape(name)).join('|');
  return text.replace(new RegExp(`(?<![A-Za-z0-9_])(?:${names})(?![A-Za-z0-9_])`, 'g'), (name) => pairs.get(name) as string);
}

/** From the project names to the neutral form of the kit. */
export const normalizeContent = (text: string, config: Names): string => rename(text, config, NEUTRAL);

/** From the neutral form of the kit to the project names. */
export const denormalizeContent = (text: string, config: Names): string => rename(text, NEUTRAL, config);

const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** The config as assignments that a shell can `eval`. Every value is quoted, whatever the schema allows in it. */
export const shellConfig = (config: UnicornConfig): string => Object.entries({
  UNICORN_BINARY: config.binaryName,
  UNICORN_WIRE_CRATE: config.wireCrate,
  UNICORN_WIRE_PATH: config.wirePath,
  UNICORN_HEADER: config.header,
  UNICORN_TRANSPORT: config.transport,
  UNICORN_SANDBOX: config.sandbox,
  UNICORN_RATTLE_REVISION: config.rattleRevision,
  UNICORN_PROJECT_CONFIG: config.projectName ?? '',
  UNICORN_BAZEL_JOBS_CONFIG: `${config.bazelJobs ?? 4}`,
  UNICORN_LEGACY_DOMAINS: (config.legacyDomains ?? []).join(' '),
}).map(([name, value]) => `${name}=${quoted(value)}\n`).join('');

if (import.meta.main) {
  try {
    const [flag, dir, ...rest] = process.argv.slice(2);
    if (flag !== '--env' || !dir || rest.length > 0) throw new Error('usage: config.ts --env <rattle directory>');
    process.stdout.write(shellConfig(loadConfig(dir)));
  } catch (error) {
    console.error(`config: ${(error as Error).message}`);
    process.exitCode = 2;
  }
}
