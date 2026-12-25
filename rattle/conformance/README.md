# conformance

One suite for every transport.

```sh
node --test conformance/run.ts
node --test --test-name-pattern='^sync-worker, bwrap' conformance/run.ts   # one of the four variants
```

It runs `sync-worker` and `async-effect`, each with the mock program as a Node script (`direct-fixture`) and as a static ELF in the real bwrap. The four variants are independent, so they can run at the same time in separate processes.

Needs Linux, Node 26, `/usr/bin/bwrap`, unprivileged user namespaces, and `cc` with a static libc. When one is missing the run fails. It does not skip, because a suite without the sandbox would look green. Inside another sandbox bwrap usually cannot start.

- `suite.ts` has all the tests. Those that use its bench also check, after `close()`, that no child process is left, not even a zombie, and no Worker thread.
- `adapters/` say how to create and call a transport. They have no test logic. `forgeGeneration` and `createHung` override two protected methods, to stand for a stale reply and a Worker that hangs.
- `fixtures/mock-core.mjs` and `mock-core.c` are the same program, with faults on demand.

To add a transport, write an adapter and add it to the list in `run.ts`.
