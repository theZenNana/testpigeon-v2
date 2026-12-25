// Reports an app page still loading after limitMs, once per continuous load. Only the shared loading PageState counts:
// an EmptyTitle (data-slot="empty-title") whose whole text is the loading title, as in the app's
// apps/bombadil/specs/pageState.ts. Chat and other spinners never carry that slot with that text; the chat panel is left out.
// Nothing is written anywhere: the caller gets the route, never the URL.
import type { Page } from 'playwright';

export type SlowLoad = { path: string; startedAt: number; elapsedMs: number };

// pageState.loading.title in the app's en.json and ro.json, plus the three-dot spelling.
const TITLES = ['Loading…', 'Se încarcă…', 'Loading...', 'Se încarcă...'];
// Letters and hyphens only: row ids are UUIDs and keys carry digits, so neither passes.
const NAME = /^[a-z][a-z-]{0,31}$/;

// Runs in the page. No named inner functions: tsx would wrap them in a __name helper the page does not have.
const read = async (titles: string[]) => {
  const href = location.href;
  const candidates = Array.from(document.querySelectorAll('[data-slot="empty-title"]')).filter((element) => {
    if (!titles.includes(element.textContent?.trim() ?? '') || element.closest('aside[aria-label="Chat panel"]')) return false;
    if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth;
  });
  // The title can have a non-empty box while a collapsed parent clips the entire panel.
  const shown = candidates.length > 0 && await new Promise<boolean>((resolve) => {
    const observer = new IntersectionObserver(entries => {
      observer.disconnect();
      resolve(entries.some(entry => entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0));
    });
    candidates.forEach(element => observer.observe(element));
  });
  return { href, origin: performance.timeOrigin, shown: shown && href === location.href };
};

const decode = (part: string) => {
  try {
    return decodeURIComponent(part);
  } catch {
    return '%';
  }
};

// The decoded route without query, hash, ids or keys: /cubes/<pack>/<cube> at most, otherwise its first part, cut at the
// first part that is no plain name. null on /pair, which is never watched.
const pathOf = (href: string): string | null => {
  const parts = new URL(href).pathname.split('/').flatMap((part) => decode(part).split('/')).filter(Boolean);
  if (parts[0] === 'pair') return null;
  const kept: string[] = [];
  for (const part of parts.slice(0, parts[0] === 'cubes' ? 3 : 1)) {
    if (!NAME.test(part)) break;
    kept.push(part);
  }
  return `/${kept.join('/')}`;
};

/** Polls the page every intervalMs; returns stop, synchronous and idempotent, after which onSlow is never called. */
export function watchLoading(page: Page, onSlow: (event: SlowLoad) => void, limitMs = 5000, intervalMs = 200): () => void {
  let stopped = false;
  // The load being timed: its document and URL, when it was first seen, whether it was reported.
  let load: { key: string; startedAt: number; reported: boolean } | undefined;
  const tick = async () => {
    const seen = await page.evaluate(read, TITLES).catch(() => undefined);
    if (stopped) return;
    if (!seen && page.isClosed()) return stop();
    const path = seen?.shown ? pathOf(seen.href) : null;
    if (!seen || path === null) load = undefined;
    else {
      const key = `${seen.origin} ${seen.href}`;
      if (load?.key !== key) load = { key, startedAt: Date.now(), reported: false };
      const elapsedMs = Date.now() - load.startedAt;
      if (!load.reported && elapsedMs >= limitMs) {
        load.reported = true;
        // The caller's error stays out of the polling loop, which runs on a timer with nobody to catch it.
        try {
          onSlow({ path, startedAt: load.startedAt, elapsedMs });
        } catch {}
      }
    }
    timer = setTimeout(tick, intervalMs).unref();
  };
  let timer = setTimeout(tick, 0).unref();
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
  };
  return stop;
}
