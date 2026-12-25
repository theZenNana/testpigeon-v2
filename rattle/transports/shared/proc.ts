// What the system says about processes. Linux only, like the sandbox.
import { readFileSync } from 'node:fs';

/** Every process below this one. */
export function below(pid: number): number[] {
  if (pid === 0) return [];
  let children = '';
  try {
    children = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8');
  } catch {
    // It has ended, or isRunning finds that it has not.
  }
  return children.split(' ').filter(Boolean).map(Number).flatMap((child) => [child, ...below(child)]);
}

/** A zombie no longer runs. When the system does not say, the process counts as running. */
export function isRunning(pid: number): boolean {
  try {
    return !/^State:\s+[ZX]/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch (error) {
    return !['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');
  }
}
