// Lucide icons as inline SVG, read from the installed lucide-static package. Only hardcoded names from our own
// code reach icon(): the name is checked before it becomes a path, and the markup comes from the package files.
import { readFileSync } from 'node:fs';

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const cache = new Map<string, string>();

export function icon(name: string): string {
  const hit = cache.get(name);
  if (hit !== undefined) return hit;
  if (!NAME.test(name)) throw new Error(`icon name must be kebab-case: ${JSON.stringify(name)}`);
  const svg = readFileSync(new URL(import.meta.resolve(`lucide-static/icons/${name}.svg`)), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s+/g, ' ')
    .replace(/ class="[^"]*"/, ' class="lucide"')
    .replace(/ width="\d+"/, ' width="16"')
    .replace(/ height="\d+"/, ' height="16"')
    .replace('<svg ', '<svg aria-hidden="true" ')
    .trim();
  if (!svg.startsWith('<svg ') || !svg.includes('stroke="currentColor"')) throw new Error(`unexpected lucide-static markup for ${name}`);
  cache.set(name, svg);
  return svg;
}
