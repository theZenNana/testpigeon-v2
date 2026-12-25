// Midscene console: pages on http://127.0.0.1:MSQA_PORT (7417), reports on 127.0.0.2, state in MSQA_DIR
// (~/.local/share/app-qa/midscene). One coordinator per state dir; a second start fails on the lock.
//   pnpm console
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as Http from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer';
import * as NodeRuntime from '@effect/platform-node/NodeRuntime';
import * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as HttpRouter from 'effect/http/HttpRouter';
import { createAccess } from './access.ts';
import { catalog } from './catalog.ts';
import { ConsoleState, consoleRoutes, openState, reportRoutes } from './http.ts';
import { serveLan } from './lan.ts';
import { discoverModels } from './models.ts';
import { targets } from './runner.ts';
import { reviewNext } from './reviews.ts';
import { startScheduler } from './scheduler.ts';
import type { Store } from './store.ts';

const project = fileURLToPath(new URL('..', import.meta.url));

// Model reviews, one at a time, apart from the test queue; polls every second while idle or after a failed step.
// Shutdown aborts the model call and waits for reviewNext to settle, so it finishes the review on an open store.
const reviewWorker = (store: Store, roots: string[]) =>
  Effect.forever(
    Effect.callback<boolean>((resume) => {
      const controller = new AbortController();
      const pending = Promise.resolve().then(() => reviewNext(store, roots, controller.signal));
      pending.then((worked) => resume(Effect.succeed(worked)), () => resume(Effect.succeed(false)));
      return Effect.promise(() => {
        controller.abort();
        return pending.then(() => undefined, () => undefined);
      });
    }).pipe(Effect.flatMap((worked) => (worked ? Effect.void : Effect.sleep('1 second')))),
  );

const layerState = Layer.effect(
  ConsoleState,
  Effect.gen(function* () {
    const dir = resolve(yield* Config.String('MSQA_DIR').pipe(Config.withDefault(join(homedir(), '.local/share/testpigeon2'))));
    const port = yield* Config.Port('MSQA_PORT').pipe(Config.withDefault(7419));
    const { store } = yield* Effect.acquireRelease(
      Effect.try({ try: () => openState(dir), catch: (error) => error }),
      (state) => Effect.sync(state.close),
    );
    // Console runs report in runs/<id>/report under the state dir; runs made with `pnpm test` in midscene_run/report.
    const roots = [join(dir, 'runs'), join(project, 'midscene_run', 'report')];
    // The lock proves no other coordinator is alive, so a run or review still marked running was cut off by the last stop.
    store.interrupt();
    store.interruptReviews();
    yield* Effect.forkScoped(startScheduler(store, dir));
    yield* Effect.forkScoped(reviewWorker(store, roots));
    const models = yield* Effect.promise(discoverModels);
    return ConsoleState.of({
      store,
      dir,
      version: JSON.parse(readFileSync(join(project, 'package.json'), 'utf8')).version,
      port,
      csrf: randomBytes(32).toString('hex'),
      key: randomBytes(32),
      roots,
      cases: catalog,
      models,
      targets,
    });
  }),
);

const listen = (host: string, port: number) => NodeHttpServer.layer(() => Http.createServer(), { host, port });

const layerServers = Layer.unwrap(
  Effect.gen(function* () {
    const { port } = yield* ConsoleState;
    return Layer.mergeAll(
      HttpRouter.serve(consoleRoutes, { disableLogger: true }).pipe(Layer.provide(listen('127.0.0.1', port))),
      HttpRouter.serve(reportRoutes, { disableLogger: true }).pipe(Layer.provide(listen('127.0.0.2', port))),
    );
  }),
);

// MSQA_LAN=1: the gateway of lan.ts, on 127.0.0.1:7418 and 192.0.2.1:7418, closed with the console.
const layerLan = Layer.effectDiscard(
  Effect.gen(function* () {
    if ((yield* Config.String('MSQA_LAN').pipe(Config.withDefault(''))) !== '1') return;
    const { dir, port } = yield* ConsoleState;
    const access = yield* Effect.acquireRelease(
      Effect.sync(() => createAccess(dir)),
      gate => Effect.sync(gate.close),
    );
    yield* serveLan(access, port);
  }),
);

NodeRuntime.runMain(Layer.launch(Layer.mergeAll(layerServers, layerLan).pipe(Layer.provide(layerState))));
