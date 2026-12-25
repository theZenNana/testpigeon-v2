import { closeSync, constants, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { NodeDefinition } from '@midscene/test';
import type { Locator, Page, WebSocket } from 'playwright';
import { guardNode, listReceived, listSent, pendingLists, startSecond } from '../console/rattle-record.ts';
import { watchLoading, type SlowLoad } from './loading.ts';

// Only what the message and the log say the limit is. The one that decides is in rattle/rules/10-record/record_watch, which
// does not send it back: change them together.
const LIMIT = 5000;
const policies = new WeakMap<Page, ReturnType<typeof loadPolicy>>();

// Keep only method, cube and elapsed time. Never persist payloads, query strings, rows or session data.
// A frame Rattle gives no answer for goes to onError: a throw here would end the process from a socket's event.
function timeLists(page: Page, log: (event: object) => void, onError: (error: unknown) => void) {
  const pending = new Map<WebSocket, Map<string, { cube: string; at: number }>>();
  function observe(socket: WebSocket) {
    const calls = new Map<string, { cube: string; at: number }>();
    pending.set(socket, calls);
    function read({ payload }: { payload: string | Buffer }, sent: boolean) {
      if (!sent && !calls.size) return;
      let raw;
      try { raw = JSON.parse(String(payload)); } catch { return; }
      for (const msg of Array.isArray(raw) ? raw : [raw]) {
        if (sent) {
          const cube = msg?.payload?.cube;
          if (listSent(msg?._tag, msg?.tag, cube).tag === 'Start') calls.set(String(msg.id), { cube, at: Date.now() });
          continue;
        }
        const key = String(msg?.requestId);
        const call = calls.get(key);
        const answer = listReceived(!!msg?.exit, call !== undefined, msg?.exit?._tag);
        if (answer.tag !== 'Done' || !call) continue;
        calls.delete(key);
        log({ type: 'cubes.list', cube: call.cube, at: call.at, elapsedMs: Date.now() - call.at, ok: answer.value });
      }
    }
    const watch = (sent: boolean) => (frame: { payload: string | Buffer }) => {
      try { read(frame, sent); } catch (error) { onError(error); }
    };
    socket.on('framesent', watch(true));
    socket.on('framereceived', watch(false));
    socket.once('close', () => pending.delete(socket));
  }
  page.on('websocket', observe);
  return (path: string) => {
    const calls = Array.from(pending.values()).flatMap(calls => Array.from(calls.values()));
    return pendingLists(path, calls.map(call => call.cube)).map(place => Date.now() - calls[place].at);
  };
}

export function loadPolicy(log: (item: object) => void, pending: (path: string) => number[], started: number) {
  const exceeded = new AbortController();
  let action = '';
  /** Without an answer from Rattle nobody watches the page, so the case stops as it does for a slow one, teardown aside. */
  const unwatched = (error: unknown) => {
    exceeded.abort(new Error('Nu pot verifica încărcarea paginilor: Rattle nu a răspuns.', { cause: error }));
  };
  return {
    signal: exceeded.signal,
    action: (name: string) => { action = name; },
    unwatched,
    slow(event: SlowLoad) {
      const { path, elapsedMs, startedAt } = event;
      // watchLoading drops what this throws, so a missing answer has to stop the case from here.
      try {
        const sec = startSecond(startedAt, started);
        const message = `Încărcare prea lungă pe ${path}. Pagina a rămas în încărcare cel puțin ${(elapsedMs / 1000).toFixed(1)} s (limita ${LIMIT / 1000} s), de la secunda ~${sec}.`;
        exceeded.abort(new Error(message));
        log({ type: 'loading', ...event, action, limitMs: LIMIT, startSec: sec, pendingListMs: pending(path) });
      } catch (error) { unwatched(error); }
    },
  };
}

export function monitorPage({ page, startedAt }: { page: Page; startedAt: Date }, runDir?: string) {
  const log = (item: object) => {
    if (!runDir) return;
    try {
      const fd = openSync(join(runDir, 'loading.jsonl'),
        constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      try { writeSync(fd, JSON.stringify(item) + '\n'); } finally { closeSync(fd); }
    } catch { console.warn('Midscene: nu pot salva timpii de încărcare.'); }
  };
  const policy: ReturnType<typeof loadPolicy> = loadPolicy(log, timeLists(page, log, error => policy.unwatched(error)), startedAt.getTime());
  policies.set(page, policy);
  return watchLoading(page, policy.slow, undefined, undefined, policy.unwatched);
}

// While waiting for New, it is still safe to stop. Race only a read, never a click or a write.
export async function beforeNew(page: Page, link: Locator) {
  const signal = policies.get(page)?.signal;
  if (!signal) return;
  signal.throwIfAborted();
  let fail!: () => void;
  const failed = new Promise<never>((_, reject) => {
    fail = () => reject(signal.reason);
    signal.addEventListener('abort', fail, { once: true });
  });
  try { await Promise.race([link.waitFor({ state: 'visible' }), failed]); }
  finally { signal.removeEventListener('abort', fail); }
  signal.throwIfAborted();
}

// A ported flow can contain an explicit delete/restore at its tail. Never interrupt a write or skip teardown.
export function guardLoading<C extends { page: Page }>(node: NodeDefinition<any, any, C>): typeof node {
  const name = node.name;
  // Rattle leaves alone the error of a node that no load may stop, even after one. Asked here, once, so that a teardown never
  // waits for an answer when it has to run.
  if (guardNode(name, true, { tag: 'Failed', value: false }) === 'Rethrow') return node;
  return { ...node, async execute(ctx) {
    const policy = policies.get(ctx.context.page);
    if (!policy) return node.execute(ctx);
    const { signal } = policy;
    policy.action(name === 'app.flowStep' ? `flowStep #${ctx.input.index}` : name);
    if (guardNode(name, signal.aborted, { tag: 'Before' }) !== 'Go') throw signal.reason;
    let result;
    try { result = await node.execute(ctx); }
    catch (error) {
      if (guardNode(name, signal.aborted, { tag: 'Failed', value: error === signal.reason }) === 'Explain')
        throw new Error(`${signal.reason.message}\n${String(error)}`, { cause: error });
      throw error;
    }
    if (guardNode(name, signal.aborted, { tag: 'Passed' }) !== 'Go') throw signal.reason;
    return result;
  } };
}
