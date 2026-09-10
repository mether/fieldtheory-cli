import type { Database, SqlJsStatic } from 'sql.js';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);

let sqlPromise: Promise<SqlJsStatic> | undefined;

function getSql(): Promise<SqlJsStatic> {
  if (!sqlPromise) {
    const initSqlJs = require('sql.js-fts5') as (opts: any) => Promise<SqlJsStatic>;
    const wasmPath = require.resolve('sql.js-fts5/dist/sql-wasm.wasm');
    const wasmBinary = fs.readFileSync(wasmPath);
    sqlPromise = initSqlJs({ wasmBinary });
  }
  return sqlPromise!;
}

/**
 * Keep readers and writers from immediately failing while another process is
 * exporting/replacing the database.  Do not rewrite an upstream-selected
 * journal mode: in particular, sql.js databases commonly use DELETE here.
 */
function configureConnection(db: Database): Database {
  const mode = String(db.exec('PRAGMA journal_mode')[0]?.values[0]?.[0] ?? '').toLowerCase();
  db.run('PRAGMA busy_timeout = 5000');
  // A database that has no persisted mode may report memory.  WAL is useful
  // for that in-memory bootstrap case, while every persisted explicit mode is
  // left untouched (DELETE, WAL, TRUNCATE, PERSIST, and OFF included).
  if (mode === 'memory') db.run('PRAGMA journal_mode = WAL');
  return db;
}

export async function openDb(filePath: string): Promise<Database> {
  const SQL = await getSql();
  if (fs.existsSync(filePath)) {
    const buf = fs.readFileSync(filePath);
    return configureConnection(new SQL.Database(buf));
  }
  return configureConnection(new SQL.Database());
}

export async function createDb(): Promise<Database> {
  const SQL = await getSql();
  return configureConnection(new SQL.Database());
}

export function saveDb(db: Database, filePath: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const data = db.export();
  const tmp = filePath + '.tmp';

  // Crash-durable write: openSync → writeSync → fsyncSync → close → rename → fsync parent dir.
  // On power loss, the target file either has the old content or the full new content —
  // never a zero-byte or partially-written bookmarks.db.
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, Buffer.from(data));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);

  try {
    const dirFd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    // Windows can't open a dir for fsync — the file fsync above is the critical guarantee.
  }
}
