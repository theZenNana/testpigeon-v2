# host-bwrap

`args.ts` holds the only arguments the program ever starts with:

```text
/usr/bin/bwrap --unshare-all --clearenv --die-with-parent --new-session
  --perms 0555 --ro-bind-data 3 /app/core --chdir / -- /app/core
```

- The transport reads the binary once through one descriptor, hashes those bytes in memory and writes the same bytes to descriptor 3. bwrap gets no path, so a file swapped after the check never runs.
- `/app/core` is the only file in the sandbox. There is no `--ro-bind / /`, so the program must be a static ELF.
- `assertHardened(args)` runs before every start. It refuses a missing flag and any other mount, `--share-net` or command.
- There is no fallback to a path-based `--ro-bind`. It would open the window between check and start again.

Needs bubblewrap with `--perms` and `--ro-bind-data` (tested with 0.13.1) and unprivileged user namespaces. In a container, see `sandbox/docker-seccomp/` in the kit repository.
