// The shared memory between the main thread and the Worker. Each generation has its own, so a late write reaches nobody.
import { FRAME_MEMORY } from '../shared/process.ts';
import type { Settings } from '../shared/types.ts';

/** Places in the control memory. size counts the bytes of the request or the reply, reason those of the text that says why the
 * program ended. pid and thread are as the system numbers them, 0 before they are known. */
export const CELL = { state: 0, generation: 1, size: 2, reason: 3, pid: 4, thread: 5 } as const;
/** gone is the last one: the program has exited, its pipes are closed, and the Worker is ending. */
export const STATE = { starting: 0, idle: 1, busy: 2, reply: 3, gone: 4 } as const;
/** One frame, then the text of the reason. */
export const MEMORY_BYTES = FRAME_MEMORY + 8192;

export type Order = 'request' | 'stop';
export interface Start {
  readonly control: Int32Array<SharedArrayBuffer>;
  readonly memory: SharedArrayBuffer;
  readonly generation: number;
  /** The digest the main thread read. The Worker reads the manifest itself and refuses another one. */
  readonly digest: string;
  readonly settings: Settings;
}
