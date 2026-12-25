import { closeSync, constants, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { NodeDefinition } from '@midscene/test';
import type { Locator, Page, WebSocket } from 'playwright';
import { watchLoading, type SlowLoad } from './loading.ts';

const LIMIT = 5000;
const policies = new WeakMap<Page, ReturnType<typeof loadPolicy>>();

// Keep only method, cube and elapsed time. Never persist payloads, query strings, rows or session data.
function timeLists(page: Page, log: (event: object) => void) {
  const pending = new Map<WebSocket, Map<string, { cube: string; at: number }>>();
  function observe(socket: WebSocket) {
    const calls = new Map<string, { cube: string; at: number }>();
    pending.set(socket, calls);
    function read({ payload }: { payload: string | Buffer }, sent: boolean) {
      if (!sent && !calls.size) return;
      let raw;
      try { raw = JSON.parse(String(payload)); } catch { return; }
      for (const msg of Array.isArray(raw) ? raw : [raw]) {
        if (sent && msg?._tag === 'Request' && msg.tag === 'cubes.list') {
          const cube = msg.payload?.cube;
          if (typeof cube === 'string' && /^[a-z0-9-]+\/[a-z0-9-]+$/.test(cube)) calls.set(String(msg.id), { cube, at: Date.now() });
        } else if (!sent && msg?.exit) {
          const key = String(msg.requestId);
          const call = calls.get(key);
          if (!call) continue;
          calls.delete(key);
          log({ type: 'cubes.list', cube: call.cube, at: call.at, elapsedMs: Date.now() - call.at, ok: msg.exit._tag === 'Success' });
        }
      }
    }
    socket.on('framesent', frame => read(frame, true));
    socket.on('framereceived', frame => read(frame, false));
    socket.once('close', () => pending.delete(socket));
  }
  page.on('websocket', observe);
  return (path: string) => Array.from(pending.values()).flatMap(calls => Array.from(calls.values()))
    .filter(call => path === '/cubes/' + call.cube).map(call => Date.now() - call.at);
}

export function loadPolicy(log: (item: object) => void, pending: (path: string) => number[], started: number) {
  const exceeded = new AbortController();
  let action = '';
  return {
    signal: exceeded.signal,
    action: (name: string) => { action = name; },
    slow(event: SlowLoad) {
      const { path, elapsedMs, startedAt } = event;
      const sec = Math.max(0, Math.floor((startedAt - started) / 1000));
      const message = `Încărcare prea lungă pe ${path}. Pagina a rămas în încărcare cel puțin ${(elapsedMs / 1000).toFixed(1)} s (limita ${LIMIT / 1000} s), de la secunda ~${sec}.`;
      exceeded.abort(new Error(message));
      log({ type: 'loading', ...event, action, limitMs: LIMIT, startSec: sec, pendingListMs: pending(path) });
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
  const policy = loadPolicy(log, timeLists(page, log), startedAt.getTime());
  policies.set(page, policy);
  return watchLoading(page, policy.slow, LIMIT);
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
  if (name === 'app.eval' || name === 'app.flowClose') return node;
  return { ...node, async execute(ctx) {
    const policy = policies.get(ctx.context.page);
    if (!policy) return node.execute(ctx);
    const flowStep = name === 'app.flowStep';
    policy.action(flowStep ? `flowStep #${ctx.input.index}` : name);
    if (!flowStep) policy.signal.throwIfAborted();
    let result;
    try { result = await node.execute(ctx); }
    catch (error) {
      if (policy.signal.aborted && error !== policy.signal.reason)
        throw new Error(`${policy.signal.reason.message}\n${String(error)}`, { cause: error });
      throw error;
    }
    if (!flowStep) policy.signal.throwIfAborted();
    return result;
  } };
}
