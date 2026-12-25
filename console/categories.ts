import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as Schema from 'effect/Schema';
import { PACK } from './pack.ts';
import { askGroupOrder, askInvitations, askPaths, askPlacements, askZoneOrder, packBytes } from './rattle.ts';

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
export const isEval = (path: string) => askPaths([path])[0].evaluation;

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

// Where a case is listed, and in what order: rattle/rules/03-catalog/tp2_plan, placement.rt and order.rt.
const PACK_BYTES = packBytes({
  rules: pack.rules, names: Object.entries(pack.groupNames), zones: Object.entries(pack.zoneGroupNames).map(([zone, names]) => [zone, Object.entries(names)] as const),
});
const question = ({ path, tags, placement }: CategoryCase) => ({ pack: PACK_BYTES, path, tags, moved: placement });
const placed = (entry: CategoryCase) => askPlacements([question(entry)])[0];
export const placement = (entry: CategoryCase): Placement => placed(entry).place;
export const isArchived = (entry: CategoryCase) => placed(entry).archived;
/** One call for each kind of question about many cases: isEval, isInvitation, placement and isArchived then answer from memory. */
export function primeCases(entries: readonly CategoryCase[]) {
  const paths = entries.map(({ path }) => path);
  askPaths(paths);
  askInvitations(paths);
  askPlacements(entries.map(question));
}

const ZONES = Object.keys(BROWSER_GROUPS);
export const compareZones = (left: string, right: string) => askZoneOrder({ left, right, listed: ZONES });
export const compareGroups = (zone: string, left: string, right: string) =>
  askGroupOrder({ left, right, listed: Object.hasOwn(BROWSER_GROUPS, zone) ? BROWSER_GROUPS[zone] : [] });
