// Reports an app page that loads for too long, once per continuous load. When that is, and what of the route a report may name,
// is Rattle's to say: rattle/rules/10-record/record_watch. Only the shared loading PageState counts:
// an EmptyTitle (data-slot="empty-title") whose whole text is the loading title, as in the app's
// apps/bombadil/specs/pageState.ts. Chat and other spinners never carry that slot with that text; the chat panel is left out.
// Nothing is written anywhere: the caller gets the route, never the URL.
import { createHash } from 'node:crypto';
import type { Page } from 'playwright';
import { routeParts, slowEvent, type Load } from '../console/rattle-record.ts';

export type SlowLoad = { path: string; startedAt: number; elapsedMs: number };

// pageState.loading.title in the app's en.json and ro.json, plus the three-dot spelling.
const TITLES = ['Loading…', 'Se încarcă…', 'Loading...', 'Se încarcă...'];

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

// The decoded route as far as a report may name it, without query, hash, ids or keys. null for a page that is never watched.
const pathOf = (href: string): string | null => {
  const parts = new URL(href).pathname.split('/').flatMap((part) => decode(part).split('/')).filter(Boolean);
  const count = routeParts(parts);
  return count === null ? null : `/${parts.slice(0, count).join('/')}`;
};

const unanswered = (error: unknown): void => { throw error; };

/** Polls the page every intervalMs; returns stop, synchronous and idempotent, after which onSlow is never called. Without
 * limitMs Rattle takes its own limit. A look without an answer from Rattle ends the watch and goes to onError; without one it
 * is an unhandled rejection, never a page that counts as loaded. */
export function watchLoading(
  page: Page, onSlow: (event: SlowLoad) => void, limitMs?: number, intervalMs = 200, onError: (error: unknown) => void = unanswered,
): () => void {
  let stopped = false;
  // The load being timed, as Rattle left it after the last look.
  let load: Load | null = null;
  const look = (seen: { href: string; origin: number; shown: boolean } | undefined): SlowLoad | undefined => {
    const path = seen ? pathOf(seen.href) : null;
    // The address never leaves this process: the key is a digest of the document and its URL.
    const key = seen && createHash('sha256').update(`${seen.origin} ${seen.href}`).digest('hex');
    const next = slowEvent(load, seen && key ? { key, isShown: seen.shown, isWatched: path !== null } : null, Date.now(), limitMs);
    load = next.load;
    if (next.slow === null || !next.load || path === null) return undefined;
    return { path, startedAt: Number(next.load.started_at), elapsedMs: Number(next.slow) };
  };
  const tick = async () => {
    const seen = await page.evaluate(read, TITLES).catch(() => undefined);
    if (stopped) return;
    if (!seen && page.isClosed()) return stop();
    let slow: SlowLoad | undefined;
    try {
      slow = look(seen);
    } catch (error) {
      stop();
      return onError(error);
    }
    if (slow) {
      // The caller's error stays out of the polling loop, which runs on a timer with nobody to catch it.
      try {
        onSlow(slow);
      } catch {}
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
