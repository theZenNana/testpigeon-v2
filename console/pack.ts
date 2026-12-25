// The scenario pack: one directory with midscene.config.ts, cases/, areas.json, categories.json and arhiva-inactiva/.
// Case paths stay relative to it (cases/<slug>.yaml), so the history holds no pack location.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// shortcut: without MSQA_PACK the pack is the private App one; the default becomes packs/demo once that pack exists.
export const PACK = resolve(process.env.MSQA_PACK ?? fileURLToPath(new URL('../packs/app', import.meta.url)));

/** What the engine reads from a pack's midscene.config.ts, the only pack file it imports: the Midscene project, its two
 * setups, blockExternal, the Nodes that run without a model (playwrightNodes), and for App the pilot's target, the second
 * session, the guard of ported cases and the probe instances.
 * shortcut: typed after the App pack, the only one with Nodes of its own; becomes an interface when packs/demo exists. */
export type PackConfig = typeof import('../packs/app/midscene.config.ts');

/** The pack's Midscene project. Midscene takes the directory of its file as the root of cases/. */
export async function loadPack(): Promise<PackConfig> {
  // The App project loads the .env at the root of this checkout on import (outside strict mode): refuse first, so its
  // variables never reach this process.
  if (existsSync(fileURLToPath(new URL('../.env', import.meta.url)))) throw new Error('.env at the root of the Midscene checkout would load into this process; move it away');
  return import(pathToFileURL(resolve(PACK, 'midscene.config.ts')).href);
}
