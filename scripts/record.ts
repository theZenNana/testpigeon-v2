// Records a new browser case live on app-test: a visible Chromium the agent drives with lines on stdin. On success the
// case lands in the pack's cases/<slug>.yaml and goes to the console queue with the DB checks; only after that run passed, without them.
//   node --import tsx scripts/record.ts <slug> "<title>" [--zone <zone> --group "<group>"] [--role reader|admin | --account <email> | --no-pair]
import { randomUUID } from 'node:crypto';
import { constants, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import { type Browser, type BrowserContextOptions, chromium } from 'playwright';
import { batchStatus, MidsceneError, startBatch } from '../console/mcp-client.ts';
import { loadPack, PACK } from '../console/pack.ts';
import { createRecording } from '../console/record-create.ts';
import { parseRecordingOptions, recordSession } from '../console/record-session.ts';
import { redact } from '../console/result.ts';
import { site } from '../console/site.ts';
import { openStore, type Placement, type Run } from '../console/store.ts';
import { monitorPage } from '../nodes/load-policy.ts';

const LIMIT_MS = 30 * 60_000;
// Queue time included: other batches may run before the validation.
const VALIDATION_LIMIT_S = 60 * 60;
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
// enters only after verifyDb=true passed, so it lands on the next stage; any other outcome leaves it out.
export const validate = Effect.fnUntraced(function* (casePath: string) {
  const first = yield* queue(casePath, true);
  let wait = first.pollAfterSeconds;
  for (let waited = wait; ; waited += wait) {
    if (waited > VALIDATION_LIMIT_S) return yield* fail(`verifyDb=true nu s-a terminat în ${VALIDATION_LIMIT_S / 60} minute: ${first.url}.`);
    yield* io.sleep(wait);
    const status = yield* io.batchStatus({ batchId: first.batchId }).pipe(Effect.mapError(error => new MidsceneError({
      message: `Nu pot citi starea validării verifyDb=true (${error.message}): ${first.url}. Nu am pus verifyDb=false în coadă.`,
    })));
    const { passed = 0, failed = 0, error = 0, interrupted = 0 } = status.counts;
    // A failure ends the wait at once; its reviews are not awaited.
    if (failed + error + interrupted > 0) {
      return yield* fail(`Validarea verifyDb=true nu a trecut (failed ${failed}, error ${error}, interrupted ${interrupted}): ${status.url}.`);
    }
    if (status.done) {
      if (status.count === 1 && passed === 1 && status.models.length === 1 && !status.blocked && !status.stoppedUnverified) break;
      return yield* fail(`Validarea verifyDb=true s-a oprit fără o rulare trecută cu model: ${status.url}.`);
    }
    wait = status.pollAfterSeconds ?? 30;
  }
  yield* queue(casePath, false);
});

async function main() {
  const USAGE = 'Folosire: node --import tsx scripts/record.ts <slug> "<titlu>" [--zone <zonă> --group "<grup>"] ' +
    '[--role reader|admin | --account <email> | --no-pair]';
  const [slug, title, ...extra] = process.argv.slice(2);
  if (!slug || title === undefined) refuse(USAGE);
  // Parsed before any DB access; the error never quotes the arguments.
  let placement: Placement | undefined;
  let login: Parameters<typeof recordSession>[0]['login'];
  try {
    ({ placement, login } = parseRecordingOptions(extra));
  } catch (error) {
    refuse(`${USAGE}\n${message(error)}`);
  }
  // site.ts reads the example site under either variable, so the run would not reach app-test.
  if (process.env.MSQA_OFFLINE !== undefined || process.env.NODE_TEST_CONTEXT !== undefined) refuse('Refuz: MSQA_OFFLINE sau NODE_TEST_CONTEXT este setat.');
  if (lstatSync(join(root, '.env'), { throwIfNoEntry: false })) refuse('Refuz: .env există în proiectul Midscene; mută-l întâi.');
  // Loaded after the .env check: the pack's project loads .env when it exists.
  const { blockExternal, attachSessions, appEnv } = await loadPack();
  if (!isDeepStrictEqual(appEnv(), appEnv({}))) refuse('Refuz: TARGET_* nu este configurația pilot appEnv({}).');
  if (process.env.MSQA_VERIFY_DB !== undefined && process.env.MSQA_VERIFY_DB !== 'true') refuse('Refuz: MSQA_VERIFY_DB oprește verificările DB.');
  // The console's own file, as in main.ts; openStore would create an empty one beside it.
  const dir = resolve(process.env.MSQA_DIR ?? join(homedir(), '.local/share/testpigeon2'));
  const history = join(dir, 'history.sqlite');
  if (!lstatSync(history, { throwIfNoEntry: false })?.isFile()) refuse(`Refuz: ${history} nu există.`);
  // A T3 process has neither variable, only the session's socket; Chromium defaults to X11 and fails without $DISPLAY.
  if (!process.env.WAYLAND_DISPLAY && !process.env.DISPLAY) {
    const runtime = process.env.XDG_RUNTIME_DIR;
    if (!runtime) refuse('Refuz: lipsesc DISPLAY, WAYLAND_DISPLAY și XDG_RUNTIME_DIR.');
    let sockets: string[];
    try {
      sockets = readdirSync(runtime, { withFileTypes: true })
        .filter(entry => entry.isSocket() && /^wayland-[0-9]+$/.test(entry.name)).map(entry => entry.name);
    } catch (error) {
      refuse(`Refuz: nu pot citi ${runtime}: ${message(error)}`);
    }
    if (sockets.length !== 1) refuse(`Refuz: fără DISPLAY și WAYLAND_DISPLAY, ${runtime} are ${sockets.length} socketuri wayland-N, nu exact unul.`);
    process.env.WAYLAND_DISPLAY = sockets[0];
  }
  const ozone = process.env.WAYLAND_DISPLAY ? ['--ozone-platform=wayland'] : [];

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
    // Screenshots notified for steps, and a look line read but not yet answered by its screenshot.
    let evidence = 0;
    let lookPending = false;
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
                // shortcut: repeats record-session's `look` keyword; replace with a refusal callback there when one exists.
                lookPending = line.trim() === 'look';
                yield line;
              }
            })(),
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
        if (run.steps?.[0]?.status === 'passed' && evidence === run.steps.length && !lookPending) {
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
