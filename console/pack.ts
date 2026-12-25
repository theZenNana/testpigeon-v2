// The scenario pack: one directory with midscene.config.ts, cases/, areas.json, categories.json and arhiva-inactiva/.
// Case paths stay relative to it (cases/<slug>.yaml), so the history holds no pack location.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Without MSQA_PACK the engine runs the demo pack.
export const PACK = resolve(process.env.MSQA_PACK ?? fileURLToPath(new URL('../packs/demo', import.meta.url)));

/** What the engine reads from a pack's midscene.config.ts, the only pack file it imports: the Midscene project, its two
 * setups, blockExternal, the Nodes that run without a model (playwrightNodes), the targets and their probe instances,
 * the second session of a recording and the guard of special cases. Typed after the demo pack, which has them all. */
export type PackConfig = typeof import('../packs/demo/midscene.config.ts');

/** The pack's Midscene project. Midscene takes the directory of its file as the root of cases/. */
export async function loadPack(): Promise<PackConfig> {
  // A pack may load the .env at the root of this checkout on import: refuse first, so its variables never reach this process.
  if (existsSync(fileURLToPath(new URL('../.env', import.meta.url)))) throw new Error('.env at the root of the Midscene checkout would load into this process; move it away');
  return import(pathToFileURL(resolve(PACK, 'midscene.config.ts')).href);
}
