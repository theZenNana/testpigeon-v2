// A program with the wire of the real one and faults on demand. The suite runs it as a direct fixture. mock-core.c does the
// same inside bwrap. The suite replaces the two marks below, byte for byte, to get another binary or the old header.
import { readSync, writeSync, openSync } from 'node:fs';

const VERSION = 'VERSION1';
const HEADER = 'HEADER14';
const MAX = 8 * 1024 * 1024;
const hasDomain = HEADER === 'HEADER14';
const HEAD = hasDomain ? 14 : 13;
let count = 0n;
/** Once set, the input is these bytes and then its end. */
let cut;

/** The input may end only before a frame: `clean` is the exit code when it ends before the first byte. */
const read = (size, clean = 1) => {
  const out = Buffer.alloc(size);
  for (let at = 0; at < size;) {
    const got = cut === undefined ? readSync(0, out, at, size - at, null) : cut.copy(out, at);
    cut = cut?.subarray(got);
    if (got === 0) process.exit(at === 0 ? clean : 1);
    at += got;
  }
  return out;
};
const write = (bytes) => { for (let at = 0; at < bytes.length;) at += writeSync(1, bytes, at); };
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const u64 = (value) => { const out = Buffer.alloc(8); out.writeBigUInt64LE(value); return out; };
const canOpen = (path, flags) => { try { openSync(path, flags); return 1; } catch { return 0; } };

for (;;) {
  const length = read(4, 0);
  const size = length.readUInt32LE(0);
  if (size < HEAD - 4 || size > MAX) process.exit(2);
  const body = read(size);
  const head = Buffer.concat([length, body.subarray(0, HEAD - 4)]);
  const op = head[HEAD - 1];
  const payload = body.subarray(HEAD - 4);
  count++;
  const reply = (data, extra = Buffer.alloc(0)) => {
    head.writeUInt32LE(HEAD - 4 + data.length, 0);
    write(Buffer.concat([head, data, extra]));
  };
  switch (op) {
    case 0: reply(payload); break; // echo
    case 1: sleep(payload.readUInt32LE(0)); reply(payload); break; // slow
    case 2: process.kill(process.pid, 'SIGKILL'); sleep(1000); break; // crash
    case 3: reply(u64(count)); break; // how many requests this process has read
    case 4: reply(Buffer.from(VERSION)); break;
    case 5: head.writeBigUInt64LE(head.readBigUInt64LE(4) + 1n, 4); reply(payload); break; // another request
    case 6: head[HEAD - 1] = 99; reply(payload); break; // another operation
    case 7: head.writeUInt32LE(MAX + 1, 0); write(head); sleep(5000); break; // over the limit
    case 8: head.writeUInt32LE(3, 0); write(head.subarray(0, 7)); sleep(5000); break; // no room for a header
    case 9: head.writeUInt32LE(HEAD - 4 + 100, 0); write(head); process.exit(0); break; // cut short
    case 10: reply(payload, Buffer.from('XXXX')); break; // bytes after the reply
    case 11: process.exit(2); break; // refused
    case 12: reply(Buffer.from([Object.keys(process.env).length, canOpen('/etc/passwd', 'r'), canOpen('/app/core', 'r+')])); break;
    case 13: reply(payload); sleep(50); write(Buffer.from('XXXX')); break; // bytes nobody asked for
    case 14: cut = Buffer.from(payload); break; // no reply: the input goes on with the payload and ends there
    default: process.exit(2);
  }
}
