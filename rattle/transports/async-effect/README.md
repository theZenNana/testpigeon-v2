# async-effect

The guarantees, files, options and errors of [sync-worker](../sync-worker/README.md), for a server that must not block. It has no Worker. Calls wait in one queue and one program answers them in order.

```ts
import { AsyncTransport } from './transports/async-effect/index.ts';

const rules = new AsyncTransport({ root: '/srv/app/rattle', binaryName: 'my_core' });
const answer = await rules.call(DOUBLE, 21, { timeoutMs: 500 });
await rules.close();
```

What differs:

- A call from inside another one waits in the queue. There is no `REENTRANCY`.
- `maxQueue` (256) limits the calls that wait. One more throws `OVERLOAD`.
- `timeoutMs` counts from the moment the call leaves the queue.
- `signal` cancels a call that still waits. A call already sent runs to its end.
- `close()` rejects calls in flight and waiting with `CLOSED`.
- The binary is read and hashed on the calling thread, once per start.

## With Effect

This directory does not import `effect`. Checked on 2026-12-25 against an Effect version that has `Context.Service`:

```ts
class Rules extends Context.Service<Rules, AsyncTransport>()('Rules') {}
const RulesLive = toEffectLayer(options, (acquire, release) =>
  Layer.effect(Rules, Effect.acquireRelease(Effect.sync(acquire), (it) => Effect.promise(() => release(it)))));
const ask = <I, O>(op: Op<I, O>, input: I) =>
  Effect.flatMap(Rules, (it) => Effect.tryPromise(attempt(it, op, input)));
```

`ask` fails with `InfraError | CodecError | DomainError`. Closing the scope of the layer ends the program. Do not wrap a stateful operation in `Effect.retry`: after a timeout nobody knows whether the program had answered.
