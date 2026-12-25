// Records a new browser case live on the site's test instance: a visible Chromium the agent drives with lines on stdin. On success the
// case lands in the pack's cases/<slug>.yaml and goes to the console queue with the DB checks; only after that run passed, without them.
//   node --import tsx scripts/record.ts <slug> "<title>" [--zone <zone> --group "<group>"] [--role reader|admin | --account <email> | --no-pair]
import { randomUUID } from 'node:crypto';
import { constants, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import { type Browser, type BrowserContextOptions, chromium } from 'playwright';
import { batchStatus, MidsceneError, startBatch } from '../console/mcp-client.ts';
import { loadPack, PACK } from '../console/pack.ts';
import { checkLaunch, isFilmComplete, pickDisplay, readLine, validateStep } from '../console/rattle-record.ts';
import { createRecording } from '../console/record-create.ts';
import { parseRecordingOptions, recordSession } from '../console/record-session.ts';
import { redact } from '../console/result.ts';
import { site } from '../console/site.ts';
import { openStore, type Placement, type Run } from '../console/store.ts';
import { monitorPage } from '../nodes/load-policy.ts';

const LIMIT_MS = 30 * 60_000;
const root = fileURLToPath(new URL('..', import.meta.url));
const message = (error: unknown) => redact(error instanceof Error ? error.message : String(error));
function refuse(reason: string): never {
  console.error(reason);
  process.exit(1);
}

// Replaced by the offline test, which has no console.
export const io = { startBatch, batchStatus, sleep: (seconds: number) => Effect.sleep(Duration.seconds(seconds)) };
const fail = (reason: string) => Effect.fail(new MidsceneError({ message: reason + ' Nu am pus verifyDb=false în coadă.' }));
const queue = (casePath: string, verifyDb: boolean) => {
  const requestId = randomUUID();
  return io.startBatch({ requestId, cases: [casePath], verifyDb }).pipe(
    Effect.tap(batch => Effect.sync(() => console.log(`Validare verifyDb=${verifyDb} în coadă: ${batch.url}`))),
    Effect.mapError(error => new MidsceneError({
      message: `Validarea verifyDb=${verifyDb} (requestId ${requestId}) nu a intrat în coadă: ${error.message}`,
    })),
  );
};

// One validation at a time: queued together, both runs of a staged case would take its large stage. verifyDb=false
// enters only after verifyDb=true passed, so it lands on the next stage; any other outcome leaves it out. Rattle says after
// each poll whether to wait on, and for how long.
export const validate = Effect.fnUntraced(function* (casePath: string) {
  const first = yield* queue(casePath, true);
  let waited = 0;
  let next = validateStep(waited, first.pollAfterSeconds, null);
  while (next.tag === 'Wait') {
    waited = next.value.waited;
    yield* io.sleep(next.value.seconds);
    const status = yield* io.batchStatus({ batchId: first.batchId }).pipe(Effect.mapError(error => new MidsceneError({
      message: `Nu pot citi starea validării verifyDb=true (${error.message}): ${first.url}. Nu am pus verifyDb=false în coadă.`,
    })));
    const { passed = 0, failed = 0, error = 0, interrupted = 0 } = status.counts;
    next = validateStep(waited, status.pollAfterSeconds, {
      passed, failed, errors: error, interrupted, runs: status.count, models: status.models.length,
      is_done: status.done, is_blocked: status.blocked, is_unverified: status.stoppedUnverified,
    });
    if (next.tag === 'Failed') {
      return yield* fail(`Validarea verifyDb=true nu a trecut (failed ${failed}, error ${error}, interrupted ${interrupted}): ${status.url}.`);
    }
    if (next.tag === 'Stopped') return yield* fail(`Validarea verifyDb=true s-a oprit fără o rulare trecută cu model: ${status.url}.`);
  }
  if (next.tag !== 'Passed') return yield* fail(`verifyDb=true nu s-a terminat în ${Math.round(waited / 60)} minute: ${first.url}.`);
  yield* queue(casePath, false);
});

async function main() {
  const USAGE = 'Folosire: node --import tsx scripts/record.ts <slug> "<titlu>" [--zone <zonă> --group "<grup>"] ' +
    '[--role reader|admin | --account <email> | --no-pair]';
  const [slug, title, ...extra] = process.argv.slice(2);
  // Parsed before any DB access; the error never quotes the arguments.
  let placement: Placement | undefined;
  let login: Parameters<typeof recordSession>[0]['login'];
  let badOptions: string | undefined;
  try {
    ({ placement, login } = parseRecordingOptions(extra));
  } catch (error) {
    badOptions = message(error);
  }
  // The console's own file, as in main.ts; openStore would create an empty one beside it.
  const dir = resolve(process.env.MSQA_DIR ?? join(homedir(), '.local/share/testpigeon2'));
  const history = join(dir, 'history.sqlite');
  const flaw = checkLaunch({
    has_slug: !!slug, has_title: title !== undefined, has_options: badOptions === undefined,
    // site.ts reads the example site under either variable, so the run would not reach the test instance.
    is_offline: process.env.MSQA_OFFLINE !== undefined, is_test: process.env.NODE_TEST_CONTEXT !== undefined,
    has_env_file: !!lstatSync(join(root, '.env'), { throwIfNoEntry: false }),
    has_history: !!lstatSync(history, { throwIfNoEntry: false })?.isFile(),
  }, process.env.MSQA_VERIFY_DB);
  if (flaw) refuse({
    Usage: USAGE, Options: `${USAGE}\n${badOptions}`, Offline: 'Refuz: MSQA_OFFLINE sau NODE_TEST_CONTEXT este setat.',
    EnvFile: 'Refuz: .env există în proiectul Midscene; mută-l întâi.', DatabaseOff: 'Refuz: MSQA_VERIFY_DB oprește verificările DB.',
    NoHistory: `Refuz: ${history} nu există.`,
  }[flaw]);
  // Loaded after the .env check: the pack's project loads .env when it exists.
  const { blockExternal, attachSessions } = await loadPack();
  // A T3 process has neither variable, only the session's socket; Chromium defaults to X11 and fails without $DISPLAY.
  const runtime = process.env.XDG_RUNTIME_DIR;
  let sockets: string[] = [];
  let unread: string | undefined;
  if (runtime) {
    try {
      sockets = readdirSync(runtime, { withFileTypes: true }).filter(entry => entry.isSocket()).map(entry => entry.name);
    } catch (error) {
      unread = message(error);
    }
  }
  const display = pickDisplay({ hasWayland: !!process.env.WAYLAND_DISPLAY, hasX11: !!process.env.DISPLAY, hasRuntime: !!runtime, sockets });
  if (display.tag === 'NoRuntime') refuse('Refuz: lipsesc DISPLAY, WAYLAND_DISPLAY și XDG_RUNTIME_DIR.');
  if (display.tag === 'NotOne') {
    refuse(unread === undefined ? `Refuz: fără DISPLAY și WAYLAND_DISPLAY, ${runtime} are ${display.value} socketuri wayland-N, nu exact unul.`
      : `Refuz: nu pot citi ${runtime}: ${unread}`);
  }
  if (display.tag === 'Socket') process.env.WAYLAND_DISPLAY = sockets[Number(display.value)];
  const ozone = display.tag === 'Other' ? [] : ['--ozone-platform=wayland'];

  let runId: string | undefined;

  // A visible Chromium as in midscene.config.ts, closed on success, error, timeout, SIGINT, SIGTERM, EOF on stdin or a
  // browser closed by hand. Its video is marked complete, and so readable, only if login passed, every step left a
  // screenshot and no look was refused; otherwise it stays on disk unmarked.
  async function perform(run: Run, runDir: string): Promise<string> {
    runId = run.id;
    const controller = new AbortController();
    const stop = (reason: string) => () => controller.abort(new Error(reason));
    const onInt = stop('SIGINT');
    const onTerm = stop('SIGTERM');
    const onClosed = stop('browser closed');
    process.once('SIGINT', onInt);
    process.once('SIGTERM', onTerm);
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    // Iterator attached now: readline drops lines typed during login and never ends an iterator made after close.
    lines[Symbol.asyncIterator]();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(LIMIT_MS)]);
    // Ends the for await in recordSession instead of waiting for the next stdin line.
    signal.addEventListener('abort', () => lines.close(), { once: true });
    const size = { width: 1440, height: 900 };
    const video = join(runDir, 'video');
    mkdirSync(video, { mode: 0o700 });
    // Screenshots notified for steps, a look line read but not yet answered, and a step whose verdict/evidence has not landed yet.
    let evidence = 0;
    let lookPending = false;
    let stepPending = false;
    let browser: Browser | undefined;
    try {
      browser = await chromium.launch({ headless: false, args: ozone });
      const options: BrowserContextOptions = {
        viewport: size, recordVideo: { dir: video, size }, locale: 'en-US', baseURL: site.testUrl, serviceWorkers: 'block',
      };
      const context = await browser.newContext(options);
      try {
        await blockExternal(context, site.testUrl);
        signal.throwIfAborted();
        // A stays in its own variable: a node may switch session.page to B.
        const page = await context.newPage();
        const session = { page, startedAt: new Date(run.startedAt!) };
        // Fires when the user closes the window or the browser; removed before the teardown closes it.
        page.once('close', onClosed);
        const unwatch = monitorPage(session, runDir);
        const closeSessions = attachSessions(session, browser, options, runDir, blockExternal, onClosed);
        try {
          return await recordSession({
            context: session, run, runDir, qaId: randomUUID().slice(0, 8), signal, placement, login,
            lines: (async function* () {
              for await (const line of lines) {
                lookPending = readLine(line).kind === 'Look';
                yield line;
              }
            })(),
            onStepPending: (pending: boolean) => {
              stepPending = pending;
            },
            notify: (info: { step: number; look?: number; screenshot: string; dom: string }) => {
              if (info.look) lookPending = false;
              else evidence++;
              console.log(JSON.stringify(info));
            },
          });
        } finally {
          page.off('close', onClosed);
          unwatch();
          // B's cleanups and close, before A's context closes and its video gets the marker.
          await closeSessions();
        }
      } finally {
        await context.close();
        // Step 0 is the login; a refused or missing screenshot leaves the count short of run.steps.
        const [login] = run.steps ?? [];
        if (isFilmComplete({ login: login ? login.status === 'passed' : null, steps: run.steps?.length ?? 0, shots: evidence, isLookPending: lookPending || stepPending })) {
          const marker = await open(join(video, '.complete'),
            constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
          await marker.close();
        }
      }
    } finally {
      await browser?.close();
      lines.close();
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
      // After teardown: an abort replaces both the YAML and the "input ended" error it caused.
      signal.throwIfAborted();
    }
  }

  const store = openStore(history);
  let recorded: Run | undefined;
  try {
    recorded = await createRecording(store, PACK, dir, slug, title, perform);
  } catch (error) {
    process.exitCode = 1;
    console.error('Înregistrarea a eșuat, cazul nu s-a publicat: ' + message(error));
  } finally {
    store.close();
  }
  // Printed before the validation wait, which may take up to an hour.
  if (runId) console.log(`https://${site.consoleHost}/runs/${runId}`);

  // A failed validation never changes the recorded run.
  if (recorded) {
    try {
      await Effect.runPromise(validate(recorded.casePath));
    } catch (error) {
      process.exitCode = 1;
      console.error(message(error) + ' Nu am reîncercat; înregistrarea rămâne cum s-a salvat.');
    }
  }
}

// The offline test imports io and validate; only the script itself records.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
