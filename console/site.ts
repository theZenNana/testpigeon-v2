// Local addresses stay outside the checkout. Offline checks always use the example site.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as Schema from 'effect/Schema';
import { askSite } from './rattle.ts';

const decodeSite = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  testUrl: Schema.String, consoleHost: Schema.String, reportHost: Schema.String,
  lanIp: Schema.String, litellm: Schema.String, image: Schema.String,
})));

export function parseSite(json: string) {
  const value = decodeSite(json);
  const { protocol, username, password, search, hash } = new URL(value.litellm);
  // Rattle first looks at how the address is written; one that is no URL then throws below.
  const isUrl = URL.canParse(value.testUrl);
  const origin = isUrl ? new URL(value.testUrl).origin : value.testUrl;
  if (!askSite({ ...value, origin, protocol, username, password, search, hash })) throw new Error('Invalid Midscene site configuration');
  if (!isUrl) throw new Error('Invalid URL');
  return value;
}

const local = join(homedir(), '.config/testpigeon2/site.json');
const example = new URL('../site.example.json', import.meta.url);
const offline = process.env.NODE_TEST_CONTEXT || process.env.MSQA_OFFLINE === '1';
export const site = parseSite(readFileSync(!offline && existsSync(local) ? local : example, 'utf8'));
export const keyPath = join(homedir(), '.local/share/testpigeon2/litellm.key');
