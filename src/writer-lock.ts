import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// bookmarks.db is a sql.js file: each writer loads it whole and writes it back whole,
// so two processes writing at once silently drop the first one's rows.

export interface WriterLockHolder {
  pid: number;
  command: string;
  startedAt: string;
  host: string;
}

export interface WriterLock {
  release: () => void;
}

export type WriterLockResult =
  | { acquired: true; lock: WriterLock; reclaimed?: WriterLockHolder }
  | { acquired: false; holder: WriterLockHolder };

export interface AcquireWriterLockOptions {
  dir: string;
  command: string;
  waitMs?: number;
  pollMs?: number;
}

export const WRITER_LOCK_FILE = 'writer.lock';

let heldDepth = 0;
let heldPath: string | undefined;

function pidIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readHolder(lockPath: string): WriterLockHolder | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<WriterLockHolder>;
    if (!Number.isInteger(value.pid) || typeof value.startedAt !== 'string') return undefined;
    return {
      pid: value.pid as number,
      command: String(value.command ?? 'unknown'),
      startedAt: value.startedAt,
      host: String(value.host ?? ''),
    };
  } catch {
    return undefined;
  }
}

function removeIfPresent(lockPath: string): void {
  try { fs.unlinkSync(lockPath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function reentrantLock(): WriterLock {
  heldDepth += 1;
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      heldDepth -= 1;
      if (heldDepth === 0 && heldPath) {
        removeIfPresent(heldPath);
        heldPath = undefined;
      }
    },
  };
}

function tryAcquire(lockPath: string, command: string): WriterLockResult {
  // A nested writer in the same process (sync --classify runs the taste pass) shares the lock.
  if (heldDepth > 0 && heldPath === lockPath) return { acquired: true, lock: reentrantLock() };
  const ownFile = readHolder(lockPath);
  if (ownFile?.pid === process.pid) {
    heldPath = lockPath;
    return { acquired: true, lock: reentrantLock() };
  }

  let reclaimed: WriterLockHolder | undefined;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        const holder: WriterLockHolder = {
          pid: process.pid,
          command,
          startedAt: new Date().toISOString(),
          host: os.hostname(),
        };
        fs.writeFileSync(fd, `${JSON.stringify(holder)}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      heldPath = lockPath;
      return { acquired: true, lock: reentrantLock(), reclaimed };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const holder = readHolder(lockPath);
      if (holder && pidIsAlive(holder.pid)) return { acquired: false, holder };
      reclaimed = holder;
      removeIfPresent(lockPath);
    }
  }
}

/** One writer at a time for the bookmarks data dir, across processes. Waits up to waitMs, then reports the holder. */
export async function acquireWriterLock(options: AcquireWriterLockOptions): Promise<WriterLockResult> {
  const waitMs = options.waitMs ?? 0;
  const pollMs = options.pollMs ?? 2_000;
  fs.mkdirSync(options.dir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(fs.realpathSync(path.resolve(options.dir)), WRITER_LOCK_FILE);
  const deadline = Date.now() + waitMs;
  for (;;) {
    const result = tryAcquire(lockPath, options.command);
    if (result.acquired || Date.now() >= deadline) return result;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
  }
}

export function writerLockWaitMs(defaultSeconds: number): number {
  const raw = process.env.FT_WRITER_LOCK_WAIT_SECONDS;
  const seconds = raw == null || raw.trim() === '' ? defaultSeconds : Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : defaultSeconds * 1_000;
}

export function describeHolder(holder: WriterLockHolder): string {
  return `pid ${holder.pid}, ${holder.command}, since ${holder.startedAt}`;
}
