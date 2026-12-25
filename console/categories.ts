import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as Schema from 'effect/Schema';
import { PACK } from './pack.ts';

export interface Placement {
  zone: string;
  group: string;
}

export interface CategoryCase {
  path: string;
  tags: string[];
  placement?: Placement;
}

/** An app evaluation, by its path alone: every other case runs in the browser, cases/e2e/ chat ones included. */
export const evalPrefix = 'cases/eval/';
export const isEval = (path: string) => path.startsWith(evalPrefix);

export const ARCHIVE = 'Arhivă';
export const CHAT = 'Chat';
export const NONE = 'Negrupate';

// The pack's own zones with their groups in order, the names its group tags show under, and its tag rules. A pack
// without categories.json has Chat, Negrupate, Arhivă and the zones its cases name in zona: tags.
const Names = Schema.Record(Schema.String, Schema.String);
const decodeCategories = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  zones: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  groupNames: Names,
  // A zone's own name for a group tag, before groupNames.
  zoneGroupNames: Schema.Record(Schema.String, Names),
  // The first rule whose tags the case has wins, so a sidebar case tagged settings goes to Setări.
  rules: Schema.Array(Schema.Struct({ tags: Schema.Array(Schema.String), zone: Schema.String, group: Schema.String })),
})));
const file = join(PACK, 'categories.json');
const pack = decodeCategories(existsSync(file) ? readFileSync(file, 'utf8') : '{"zones":{},"groupNames":{},"zoneGroupNames":{},"rules":[]}');
export const BROWSER_GROUPS: Record<string, readonly string[]> = pack.zones;

// A case placed by hand in its YAML carries these tags; the page groups by their value and never shows them.
const ZONE = 'zona:';
const GROUP = 'grup:';
// Maps, so a tag named like an Object.prototype key finds nothing.
const names = (record: Record<string, string>) => new Map(Object.entries(record));
const groupNames = names(pack.groupNames);
const zoneGroupNames = new Map(Object.entries(pack.zoneGroupNames).map(([zone, record]) => [zone, names(record)]));
const groupName = (zone: string, group: string) => zoneGroupNames.get(zone)?.get(group) ?? groupNames.get(group) ?? group;
/** A manual move first; cases/e2e/ go to Arhivă and cases/eval/ to Chat whatever their tags; then zona:, then the pack's rules. */
export const placement = (entry: CategoryCase): Placement => {
  if (entry.placement?.zone) return entry.placement;
  const value = (prefix: string) => entry.tags.find((tag) => tag.startsWith(prefix))?.slice(prefix.length).trim() || undefined;
  const fixed = entry.path.startsWith('cases/e2e/') ? ARCHIVE : isEval(entry.path) ? CHAT : value(ZONE);
  const rule = pack.rules.find(({ tags }) => tags.every((tag) => entry.tags.includes(tag))) ?? { zone: NONE, group: '' };
  const zone = fixed ?? rule.zone;
  return { zone, group: groupName(zone, value(GROUP) ?? (fixed ? '' : rule.group)) };
};

const ZONES = [...Object.keys(BROWSER_GROUPS), CHAT, NONE, ARCHIVE];
// A custom zone sits between Chat and Negrupate, a custom group after the listed ones; sort is stable, so they keep their order.
const zoneRank = (zone: string) => (ZONES.includes(zone) ? ZONES.indexOf(zone) : ZONES.indexOf(CHAT) + 0.5);
export function compareZones(a: string, b: string): number {
  return zoneRank(a) - zoneRank(b);
}
export function compareGroups(zone: string, a: string, b: string): number {
  const order = Object.hasOwn(BROWSER_GROUPS, zone) ? BROWSER_GROUPS[zone] : [];
  const rank = (group: string) => (order.includes(group) ? order.indexOf(group) : order.length);
  return rank(a) - rank(b);
}
