// Local addresses stay outside the checkout. Offline checks always use the example site.
import { existsSync, readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as Schema from 'effect/Schema';

const decodeSite = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  testUrl: Schema.String, consoleHost: Schema.String, reportHost: Schema.String,
  lanIp: Schema.String, litellm: Schema.String, image: Schema.String,
})));

export function parseSite(json: string) {
  const value = decodeSite(json);
  const api = new URL(value.litellm);
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(value.testUrl) || new URL(value.testUrl).origin !== value.testUrl ||
      ![value.consoleHost, value.reportHost].every(host => /^[a-z0-9.-]+$/.test(host)) ||
      value.consoleHost === value.reportHost || !isIPv4(value.lanIp) ||
      !['http:', 'https:'].includes(api.protocol) || api.username || api.password || api.search || api.hash ||
      !/^[a-z0-9][a-z0-9._:/-]*$/i.test(value.image)) throw new Error('Invalid Midscene site configuration');
  return value;
}

const local = join(homedir(), '.config/app-qa/midscene.json');
const example = new URL('../site.example.json', import.meta.url);
const offline = process.env.NODE_TEST_CONTEXT || process.env.MSQA_OFFLINE === '1';
export const site = parseSite(readFileSync(!offline && existsSync(local) ? local : example, 'utf8'));
export const composeDir = join(homedir(), '.local/share/app-test/compose');
export const keyPath = join(homedir(), '.local/share/app-dev/compose/secrets/litellm.key');
