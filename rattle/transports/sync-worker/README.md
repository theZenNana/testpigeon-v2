# sync-worker

A synchronous call to the sandboxed program, for code that cannot wait on a promise, such as a SQLite transaction.

```ts
import { SyncWorkerTransport, type Op } from './transports/sync-worker/index.ts';

const DOUBLE: Op<number, number> = {
  domain: 1, op: 0, cacheable: true,
  encode: (writer, value) => { writer.u32('value', value); },
  decode: (reader) => reader.u32('double'),
};

const rules = new SyncWorkerTransport({ root: '/srv/app/rattle', binaryName: 'my_core' });
rules.warm();                       // before BEGIN IMMEDIATE, so that the start is not under the lock
const answer = rules.call(DOUBLE, 21);
rules.close();                      // returns once the Worker and the program are gone
```

Declare each operation once, as a constant. The cache keeps separate answers for each `decode` function, so a new closure on every call never hits.

## Files it expects

`<root>/core/manifest.sha256` is one line, `<sha256>  <binaryName>`. The binary is `<root>/bin/<sha256>/<binaryName>`. Neither may be reached through a symlink below `root`, and neither the binary nor its directory may have a write bit. No environment variable replaces them.

## What it guarantees

| Requirement | How |
| --- | --- |
| Generations | Each start is a new generation with its own shared memory. A reply that claims another one throws `GENERATION_MISMATCH`. |
| No re-entrancy | A call from inside a call throws `REENTRANCY` and does not touch the memory. |
| Confirmed stop | The old Worker thread, sandbox and program are gone before the next start. If that takes longer than `teardownMs`, calls throw `TEARDOWN`. |
| Clean rollback | A crash or a timeout throws from `call()`. Nothing is sent twice. |
| Limits | 8 MiB per frame and `maxBatchItems` per list, in requests and in replies. |
| Verified bytes | The Worker reads the manifest and the binary itself and starts the bytes it hashed. A new digest ends the old program at the next uncached call. |
| Clean end | `close()` returns once nothing is left. It is final. A process that ends without it takes the program with it. |

## Options

`header` (`v2-14`), `timeoutMs` (1000, the start included), `teardownMs` (1000), `maxBatchItems` (65536), `cacheEntries` (10000 per generation), `cacheBytes` (32 MiB per generation). `execMode: 'direct-fixture'` runs a Node script without a sandbox, and throws unless `testOnlyAllowDirectFixture` is set.

## Errors

- `InfraError`: there is no answer. `code` says why. A malformed reply frame is here too, with the `CodecError` as its `cause` when the main thread found it.
- `CodecError`: a value does not fit the wire, or the reply payload does not fit the decoder.
- `DomainError`: the program refused the request (`REFUSED`, exit code 2), or a decoder threw its own.

An answer is deeply frozen. It may hold primitives, plain objects, arrays and `Uint8Array`. Bytes are copied for every caller.

When the Worker itself hangs, a call can take up to `timeoutMs` plus twice `teardownMs`. Keep the sum below the busy timeout of your database. After that the dead sandbox stays a zombie until the process ends.

A bundler must keep `worker.ts` as a separate file next to `index.ts`. Linux only.
