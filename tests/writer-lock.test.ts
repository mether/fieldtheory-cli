import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb, saveDb } from '../src/db.js';
import { acquireWriterLock, WRITER_LOCK_FILE } from '../src/writer-lock.js';

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'ft-writer-lock-'));
}

function plantLock(dir: string, pid: number): void {
  fs.writeFileSync(
    path.join(dir, WRITER_LOCK_FILE),
    JSON.stringify({ pid, command: 'classify-taste', startedAt: '2026-11-17T07:00:00.000Z', host: 'test' }),
  );
}

test('db: two writers saving the same sql.js file lose the first writer\'s rows (the hazard the lock prevents)', async () => {
  const dir = await tempDir();
  const file = path.join(dir, 'bookmarks.db');
  const seed = await openDb(file);
  seed.run('CREATE TABLE t (id TEXT)');
  saveDb(seed, file);

  const sync = await openDb(file);
  const taste = await openDb(file);
  sync.run("INSERT INTO t VALUES ('from-sync')");
  saveDb(sync, file);
  taste.run("INSERT INTO t VALUES ('from-taste')");
  saveDb(taste, file);

  const after = await openDb(file);
  const ids = after.exec('SELECT id FROM t')[0]?.values.map((row) => row[0]) ?? [];
  assert.deepEqual(ids, ['from-taste']);
});

test('writer lock: a second process is refused while a live process holds it', async () => {
  const dir = await tempDir();
  plantLock(dir, process.ppid);
  const result = await acquireWriterLock({ dir, command: 'sync', waitMs: 0 });
  assert.equal(result.acquired, false);
  if (!result.acquired) {
    assert.equal(result.holder.pid, process.ppid);
    assert.equal(result.holder.command, 'classify-taste');
  }
  assert.ok(fs.existsSync(path.join(dir, WRITER_LOCK_FILE)), 'the holder\'s lock stays in place');
});

test('writer lock: waits for the holder to finish, then takes the lock', async () => {
  const dir = await tempDir();
  plantLock(dir, process.ppid);
  setTimeout(() => fs.unlinkSync(path.join(dir, WRITER_LOCK_FILE)), 50);
  const result = await acquireWriterLock({ dir, command: 'sync', waitMs: 2_000, pollMs: 10 });
  assert.equal(result.acquired, true);
  if (result.acquired) result.lock.release();
});

test('writer lock: reclaims a lock left by a dead process', async () => {
  const dir = await tempDir();
  plantLock(dir, 2_147_483_000);
  const result = await acquireWriterLock({ dir, command: 'sync', waitMs: 0 });
  assert.equal(result.acquired, true);
  if (result.acquired) {
    assert.equal(result.reclaimed?.pid, 2_147_483_000);
    result.lock.release();
  }
  assert.equal(fs.existsSync(path.join(dir, WRITER_LOCK_FILE)), false);
});

test('writer lock: is re-entrant in one process and released only by the outermost holder', async () => {
  const dir = await tempDir();
  const outer = await acquireWriterLock({ dir, command: 'sync', waitMs: 0 });
  const inner = await acquireWriterLock({ dir, command: 'classify-taste', waitMs: 0 });
  assert.equal(outer.acquired && inner.acquired, true);
  if (!outer.acquired || !inner.acquired) return;
  inner.lock.release();
  assert.ok(fs.existsSync(path.join(dir, WRITER_LOCK_FILE)), 'inner release keeps the lock');
  outer.lock.release();
  assert.equal(fs.existsSync(path.join(dir, WRITER_LOCK_FILE)), false);
});

test('writer lock: a lock file that holds this process id is re-entrant', async () => {
  const dir = await tempDir();
  plantLock(dir, process.pid);
  const result = await acquireWriterLock({ dir, command: 'classify-taste', waitMs: 0 });
  assert.equal(result.acquired, true);
  if (result.acquired) result.lock.release();
});
