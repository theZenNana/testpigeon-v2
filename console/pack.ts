// The scenario pack: one directory with midscene.config.ts, cases/, areas.json, categories.json and arhiva-inactiva/.
// Case paths stay relative to it (cases/<slug>.yaml), so the history holds no pack location.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Page } from 'playwright';

// Without MSQA_PACK the engine runs the demo pack.
export const PACK = resolve(process.env.MSQA_PACK ?? fileURLToPath(new URL('../packs/demo', import.meta.url)));

/** Runs one named part of a local case. It passes when the action resolves, and then the page is photographed. */
export type LocalStep = (name: string, action: () => Promise<void>) => Promise<void>;
/** A case the pack writes in TypeScript, listed as cases/local/<slug>.ts and run without a model in a process of its own.
 * rattle/rules/11-local says which slug, limit and tags are accepted. */
export interface PackLocalCase {
  slug: string;
  title: string;
  /** At most one `zona:`; without one the case is listed under Local. */
  tags?: readonly string[];
  /** 1000 to 300000, the start of the browser included; 120000 when absent. */
  timeoutMs?: number;
  /** Change it when code that `run` calls changes: the version of the case covers only the text of `run` itself. */
  revision?: string;
  run(page: Page, step: LocalStep): Promise<void>;
}

/** What the engine reads from a pack's midscene.config.ts, the only pack file it imports: the Midscene project, its two
 * setups, blockExternal, the Nodes that run without a model (playwrightNodes), the targets and their probe instances,
 * the second session of a recording and the guard of special cases. Typed after the demo pack, which has them all but
 * the optional localTests. */
export type PackConfig = typeof import('../packs/demo/midscene.config.ts') & { localTests?: readonly PackLocalCase[] };

/** The pack's Midscene project. Midscene takes the directory of its file as the root of cases/. */
export async function loadPack(): Promise<PackConfig> {
  // A pack may load the .env at the root of this checkout on import: refuse first, so its variables never reach this process.
  if (existsSync(fileURLToPath(new URL('../.env', import.meta.url)))) throw new Error('.env at the root of the Midscene checkout would load into this process; move it away');
  return import(pathToFileURL(resolve(PACK, 'midscene.config.ts')).href);
}
