import type { Database } from 'sql.js';
import fs from 'node:fs';
import path from 'node:path';
import { openDb, saveDb } from './db.js';
import { ensureTasteSchema, rebuildTasteDerived } from './bookmarks-db.js';
import { tasteAttemptsPath, tasteExportPath, twitterBookmarksIndexPath } from './paths.js';
import type { VisionUsage } from './vision-engine.js';

export interface TasteRow {
  asset_key: string;
  bookmark_id: string | null;
  tweet_id: string | null;
  source_url: string | null;
  local_path: string | null;
  media_kind: string | null;
  cover_of: string | null;
  pending_mp4: number | null;
  record_json: string;
  vocabulary_sha256: string | null;
  prompt_sha256: string | null;
  lineage: string | null;
  engine: string | null;
  model: string | null;
  cost_usd: number | null;
  tagged_at: string | null;
  usage: VisionUsage | null;
  cost_source: string | null;
  repair_attempts?: number | null;
  repair_reason?: string | null;
}

export type TasteRowInput = Partial<TasteRow> & Record<string, unknown>;
export type AssetCandidate = string | Record<string, unknown>;

export interface TasteStoreOptions {
  dbPath?: string;
  clock?: () => number;
  threshold?: number;
  saveThreshold?: number;
  intervalMs?: number;
  saveIntervalMs?: number;
}

export interface TasteSearchResult {
  rowid: number;
  id: string;
  url: string;
  text: string;
  authorHandle?: string;
  authorName?: string;
  postedAt?: string | null;
  score: number;
}

export interface AttemptsReconciliation {
  outcomeUnknown: string[];
  failureCounts: Map<string, number>;
}

const DEFAULT_THRESHOLD = 25;
const DEFAULT_INTERVAL_MS = 60_000;

interface StoreState {
  dbPath: string;
  db: Database;
  clock: () => number;
  threshold: number;
  intervalMs: number;
  pendingRows: number;
  lastSaveAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

let defaults: Required<Pick<TasteStoreOptions, 'clock' | 'threshold' | 'intervalMs'>> = {
  clock: () => Date.now(),
  threshold: DEFAULT_THRESHOLD,
  intervalMs: DEFAULT_INTERVAL_MS,
};
let state: StoreState | undefined;

function stringValue(value: unknown): string | null {
  return typeof value === 'string' ? value : value == null ? null : String(value);
}

function numberValue(value: unknown): number | null {
  if (value == null || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function repairAttemptsValue(value: unknown): number | null {
  const parsed = numberValue(value);
  return parsed != null && Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function repairReasonValue(value: unknown): string | null {
  if (value == null || value === '') return null;
  return String(value).slice(0, 500);
}

/** Keep null object properties out of persisted tag records and their exports. */
function withoutNullProperties(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => withoutNullProperties(item));
  if (!value || typeof value !== 'object') return value;
  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (child !== null) output[key] = withoutNullProperties(child);
  }
  return output;
}

function normaliseRecordJson(value: unknown): string {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      const normalised = JSON.stringify(withoutNullProperties(parsed));
      return normalised === undefined ? value : normalised;
    } catch {
      return value;
    }
  }
  const normalised = JSON.stringify(withoutNullProperties(value));
  if (normalised === undefined) throw new Error('Taste record_json must be JSON serializable.');
  return normalised;
}

function recordRepairMetadata(recordJson: string): { repairAttempts: number | null; repairReason: string | null } {
  try {
    const parsed = JSON.parse(recordJson) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { repairAttempts: null, repairReason: null };
    }
    const record = parsed as Record<string, unknown>;
    return {
      repairAttempts: repairAttemptsValue(record.repair_attempts),
      repairReason: repairReasonValue(record.repair_reason),
    };
  } catch {
    return { repairAttempts: null, repairReason: null };
  }
}

function usageValue(value: unknown): VisionUsage | null {
  if (value == null || value === '') return null;
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { return null; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const object = parsed as Record<string, unknown>;
  const read = (camel: string, snake: string): number => numberValue(object[camel] ?? object[snake]) ?? 0;
  return {
    inputTokens: read('inputTokens', 'input_tokens'),
    cachedInputTokens: read('cachedInputTokens', 'cached_input_tokens'),
    cacheWriteInputTokens: read('cacheWriteInputTokens', 'cache_write_input_tokens'),
    outputTokens: read('outputTokens', 'output_tokens'),
    reasoningOutputTokens: read('reasoningOutputTokens', 'reasoning_output_tokens'),
  };
}

function pick(row: TasteRowInput, snake: string, camel: string): unknown {
  return row[snake] ?? row[camel];
}

function normalizeRow(input: TasteRowInput, clock: () => number): TasteRow {
  const assetKey = stringValue(pick(input, 'asset_key', 'assetKey'));
  if (!assetKey) throw new Error('Taste row is missing asset_key.');

  const record = pick(input, 'record_json', 'recordJson') ?? input.record;
  let recordJson: string;
  if (typeof record === 'string') recordJson = normaliseRecordJson(record);
  else if (record && typeof record === 'object') recordJson = normaliseRecordJson(record);
  else throw new Error(`Taste row ${assetKey} is missing record_json.`);

  const metadata = recordRepairMetadata(recordJson);
  let repairAttempts = repairAttemptsValue(input.repair_attempts ?? input.repairAttempts) ?? metadata.repairAttempts;
  let repairReason = repairReasonValue(input.repair_reason ?? input.repairReason) ?? metadata.repairReason;
  try {
    const parsed = JSON.parse(recordJson) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const recordObject = parsed as Record<string, unknown>;
      let changed = false;
      if (repairAttempts != null && repairAttempts > 0 && recordObject.repair_attempts !== repairAttempts) {
        recordObject.repair_attempts = repairAttempts;
        changed = true;
      }
      if (repairReason != null && recordObject.repair_reason !== repairReason) {
        recordObject.repair_reason = repairReason;
        changed = true;
      }
      if (changed) recordJson = JSON.stringify(recordObject);
    }
  } catch {
    // Preserve the caller's record_json when it is not parseable.
  }

  const taggedAt = stringValue(pick(input, 'tagged_at', 'taggedAt')) ?? new Date(clock()).toISOString();
  return {
    asset_key: assetKey,
    bookmark_id: stringValue(pick(input, 'bookmark_id', 'bookmarkId')),
    tweet_id: stringValue(pick(input, 'tweet_id', 'tweetId')),
    source_url: stringValue(pick(input, 'source_url', 'sourceUrl')),
    local_path: stringValue(pick(input, 'local_path', 'localPath')),
    media_kind: stringValue(pick(input, 'media_kind', 'mediaKind')),
    cover_of: stringValue(pick(input, 'cover_of', 'coverOf')),
    pending_mp4: numberValue(pick(input, 'pending_mp4', 'pendingMp4')),
    record_json: recordJson,
    vocabulary_sha256: stringValue(input.vocabulary_sha256 ?? input.vocabularyHash ?? input.vocabularySha256),
    prompt_sha256: stringValue(input.prompt_sha256 ?? input.promptHash ?? input.promptSha256),
    lineage: stringValue(input.lineage) ?? 'arrival',
    engine: stringValue(input.engine),
    model: stringValue(input.model),
    cost_usd: numberValue(input.cost_usd ?? input.costUsd ?? input.costUSD),
    tagged_at: taggedAt,
    usage: usageValue(input.usage),
    cost_source: stringValue(input.cost_source ?? input.costSource),
    repair_attempts: repairAttempts,
    repair_reason: repairReason,
  };
}

function applyOptions(options?: TasteStoreOptions): void {
  if (!options) return;
  if (options.clock) defaults.clock = options.clock;
  const threshold = options.threshold ?? options.saveThreshold;
  if (threshold != null) {
    if (!Number.isInteger(threshold) || threshold < 1) throw new Error('Taste save threshold must be a positive integer.');
    defaults.threshold = threshold;
  }
  const intervalMs = options.intervalMs ?? options.saveIntervalMs;
  if (intervalMs != null) {
    if (!Number.isFinite(intervalMs) || intervalMs < 0) throw new Error('Taste save interval must be non-negative.');
    defaults.intervalMs = intervalMs;
  }
}

function flushState(): boolean {
  if (!state || state.pendingRows === 0) return false;
  saveDb(state.db, state.dbPath);
  state.pendingRows = 0;
  state.lastSaveAt = state.clock();
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = undefined;
  }
  return true;
}

function scheduleFlush(current: StoreState): void {
  if (current.intervalMs <= 0 || current.timer) return;
  current.timer = setTimeout(() => {
    if (state !== current) return;
    current.timer = undefined;
    flushState();
  }, current.intervalMs);
  current.timer.unref?.();
}

async function getState(options?: TasteStoreOptions): Promise<StoreState> {
  applyOptions(options);
  const dbPath = options?.dbPath ?? twitterBookmarksIndexPath();
  if (state && state.dbPath !== dbPath) {
    flushState();
    state.db.close();
    state = undefined;
  }
  if (state) {
    // Tests and callers may supply a new clock or batching values between calls.
    state.clock = defaults.clock;
    state.threshold = defaults.threshold;
    state.intervalMs = defaults.intervalMs;
    return state;
  }
  const db = await openDb(dbPath);
  ensureTasteSchema(db);
  state = {
    dbPath,
    db,
    clock: defaults.clock,
    threshold: defaults.threshold,
    intervalMs: defaults.intervalMs,
    pendingRows: 0,
    lastSaveAt: defaults.clock(),
  };
  return state;
}

/** Configure batching for a caller or a deterministic test. */
export function configureTasteStore(options: Omit<TasteStoreOptions, 'dbPath'>): void {
  applyOptions(options);
  if (state) {
    state.clock = defaults.clock;
    state.threshold = defaults.threshold;
    state.intervalMs = defaults.intervalMs;
  }
}

/** Flush pending rows. The nightly export and import paths use this boundary. */
export function flushTasteStore(): void {
  flushState();
}

/** Close the in-memory handle after flushing; useful for test isolation. */
export function closeTasteStore(): void {
  flushState();
  if (state?.timer) clearTimeout(state.timer);
  state?.db.close();
  state = undefined;
}

function rowValues(row: TasteRow): Array<string | number | null> {
  return [
    row.asset_key, row.bookmark_id, row.tweet_id, row.source_url, row.local_path,
    row.media_kind, row.cover_of, row.pending_mp4, row.record_json,
    row.vocabulary_sha256, row.prompt_sha256, row.lineage, row.engine, row.model,
    row.cost_usd, row.tagged_at, row.usage ? JSON.stringify(row.usage) : null, row.cost_source,
  ];
}

function isSqliteBusy(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /SQLITE_BUSY|database is locked|database table is locked/i.test(message);
}

/**
 * sqlite's busy_timeout handles the normal wait.  A second attempt is still
 * useful when the other writer releases its lock at the timeout boundary (and
 * keeps a transient SQLITE_BUSY from becoming a failed taste result).
 */
function withBusyRetry<T>(operation: () => T): T {
  let retried = false;
  while (true) {
    try {
      return operation();
    } catch (error) {
      if (retried || !isSqliteBusy(error)) throw error;
      retried = true;
    }
  }
}

function writeRows(current: StoreState, rows: TasteRow[], rebuildAll: boolean): void {
  withBusyRetry(() => {
    const affected = new Set<string>();
    current.db.run('BEGIN TRANSACTION');
    try {
      for (const row of rows) {
        current.db.run(
          `INSERT OR REPLACE INTO bookmark_media_taste
           (asset_key, bookmark_id, tweet_id, source_url, local_path, media_kind,
            cover_of, pending_mp4, record_json, vocabulary_sha256, prompt_sha256,
            lineage, engine, model, cost_usd, tagged_at, usage, cost_source)
           VALUES (${Array(18).fill('?').join(',')})`,
          rowValues(row),
        );
        if (row.bookmark_id) affected.add(row.bookmark_id);
      }
      if (rebuildAll) rebuildTasteDerived(current.db);
      else rebuildTasteDerived(current.db, affected);
      current.db.run('COMMIT');
    } catch (error) {
      try { current.db.run('ROLLBACK'); } catch { /* preserve the original error */ }
      throw error;
    }
  });
}

/** Upsert taste rows and maintain derived bookmark text/FTS in the same transaction. */
export async function upsertRows(rows: TasteRowInput[], options?: TasteStoreOptions): Promise<{ rowCount: number; saved: boolean }> {
  const current = await getState(options);
  if (rows.length === 0) return { rowCount: 0, saved: false };
  const normalized = rows.map((row) => normalizeRow(row, current.clock));
  writeRows(current, normalized, false);

  current.pendingRows += normalized.length;
  const elapsed = current.clock() - current.lastSaveAt;
  let saved = false;
  if (current.pendingRows >= current.threshold || elapsed >= current.intervalMs) saved = flushState();
  else scheduleFlush(current);
  return { rowCount: normalized.length, saved };
}

function candidateKey(candidate: AssetCandidate): string | null {
  if (typeof candidate === 'string') return candidate;
  return stringValue(candidate.asset_key ?? candidate.assetKey ?? candidate.key ?? candidate.local_path ?? candidate.localPath);
}

async function dbForRead(options?: TasteStoreOptions): Promise<{ db: Database; owned: boolean }> {
  const current = await getState(options);
  return { db: current.db, owned: false };
}

export async function untaggedAssets(candidates: AssetCandidate[], vocabularyHash: string): Promise<AssetCandidate[]>;
export async function untaggedAssets(vocabularyHash: string): Promise<TasteRow[]>;
export async function untaggedAssets(
  candidatesOrHash: AssetCandidate[] | string,
  vocabularyHash?: string,
): Promise<AssetCandidate[] | TasteRow[]> {
  const current = await getState();
  if (typeof candidatesOrHash === 'string') {
    const rows = current.db.exec(
      `SELECT asset_key, bookmark_id, tweet_id, source_url, local_path, media_kind,
              cover_of, pending_mp4, record_json, vocabulary_sha256, prompt_sha256,
              lineage, engine, model, cost_usd, tagged_at, usage, cost_source
       FROM bookmark_media_taste
       WHERE (vocabulary_sha256 IS NULL OR vocabulary_sha256 <> ?) AND (lineage IS NULL OR lineage <> 'legacy')
       ORDER BY asset_key`,
      [candidatesOrHash],
    );
    return mapTasteRows(rows[0]?.values ?? []);
  }
  if (typeof vocabularyHash !== 'string') throw new Error('untaggedAssets requires vocabularyHash.');
  const result: AssetCandidate[] = [];
  for (const candidate of candidatesOrHash) {
    const key = candidateKey(candidate);
    if (!key) continue;
    const rows = current.db.exec('SELECT vocabulary_sha256, lineage FROM bookmark_media_taste WHERE asset_key = ?', [key]);
    const row = rows[0]?.values?.[0];
    if (!row || (row[1] !== 'legacy' && row[0] !== vocabularyHash)) result.push(candidate);
  }
  return result;
}

export async function staleAssets(vocabularyHash: string): Promise<TasteRow[]> {
  const current = await getState();
  const rows = current.db.exec(
    `SELECT asset_key, bookmark_id, tweet_id, source_url, local_path, media_kind,
            cover_of, pending_mp4, record_json, vocabulary_sha256, prompt_sha256,
            lineage, engine, model, cost_usd, tagged_at, usage, cost_source
     FROM bookmark_media_taste
     WHERE (vocabulary_sha256 IS NULL OR vocabulary_sha256 <> ?) AND (lineage IS NULL OR lineage <> 'legacy')
     ORDER BY asset_key`,
    [vocabularyHash],
  );
  return mapTasteRows(rows[0]?.values ?? []);
}

function mapTasteRows(values: unknown[][]): TasteRow[] {
  return values.map((row) => {
    const recordJson = normaliseRecordJson(String(row[8] ?? ''));
    const metadata = recordRepairMetadata(recordJson);
    return {
      asset_key: String(row[0]),
      bookmark_id: stringValue(row[1]),
      tweet_id: stringValue(row[2]),
      source_url: stringValue(row[3]),
      local_path: stringValue(row[4]),
      media_kind: stringValue(row[5]),
      cover_of: stringValue(row[6]),
      pending_mp4: numberValue(row[7]),
      record_json: recordJson,
      vocabulary_sha256: stringValue(row[9]),
      prompt_sha256: stringValue(row[10]),
      lineage: stringValue(row[11]),
      engine: stringValue(row[12]),
      model: stringValue(row[13]),
      cost_usd: numberValue(row[14]),
      tagged_at: stringValue(row[15]),
      usage: usageValue(row[16]),
      cost_source: stringValue(row[17]),
      repair_attempts: metadata.repairAttempts,
      repair_reason: metadata.repairReason,
    };
  });
}

export async function exportJsonl(filePath = tasteExportPath()): Promise<number> {
  const current = await getState();
  flushState();
  const rows = current.db.exec(
    `SELECT asset_key, bookmark_id, tweet_id, source_url, local_path, media_kind,
            cover_of, pending_mp4, record_json, vocabulary_sha256, prompt_sha256,
            lineage, engine, model, cost_usd, tagged_at, usage, cost_source
     FROM bookmark_media_taste ORDER BY asset_key`,
  );
  const serialized = mapTasteRows(rows[0]?.values ?? []).map((row) => JSON.stringify(row)).join('\n');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, serialized ? `${serialized}\n` : '', 'utf8');
  return rows[0]?.values?.length ?? 0;
}

export async function importJsonl(filePath = tasteExportPath()): Promise<number> {
  const current = await getState();
  const content = fs.readFileSync(filePath, 'utf8');
  const rows: TasteRow[] = [];
  for (const [index, line] of content.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new Error(`Invalid taste export JSON on line ${index + 1}: ${(error as Error).message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid taste export row on line ${index + 1}.`);
    }
    rows.push(normalizeRow(parsed as TasteRowInput, current.clock));
  }

  // Import is also the migration boundary for derived text. Rebuild every
  // bookmark so rows already in the database pick up newly indexed fields.
  writeRows(current, rows, true);
  // Import is an explicit durability boundary even when the input is empty.
  // Do not rely on pendingRows here: a prior call may have already flushed it.
  saveDb(current.db, current.dbPath);
  current.pendingRows = 0;
  current.lastSaveAt = current.clock();
  if (current.timer) {
    clearTimeout(current.timer);
    current.timer = undefined;
  }
  return rows.length;
}

function configuredNow(): number {
  return defaults.clock();
}

export function appendAttempt(
  assetKey: string,
  hashes: {
    vocabulary_sha256?: string;
    prompt_sha256?: string;
    vocabularyHash?: string;
    promptHash?: string;
    vocabularySha256?: string;
    promptSha256?: string;
  },
): void {
  const line = {
    kind: 'attempt',
    asset_key: assetKey,
    vocabulary_sha256: hashes.vocabulary_sha256 ?? hashes.vocabularyHash ?? hashes.vocabularySha256 ?? null,
    prompt_sha256: hashes.prompt_sha256 ?? hashes.promptHash ?? hashes.promptSha256 ?? null,
    timestamp: new Date(configuredNow()).toISOString(),
  };
  const filePath = tasteAttemptsPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(line)}\n`, 'utf8');
}

export function appendResult(
  assetKey: string,
  outcome: string,
  costUsd?: number | null,
  detail?: string | null | VisionUsage,
  usage?: VisionUsage | null,
  repairAttempts?: number,
  repairReason?: string | null,
  normalised?: string[] | null,
  retryReason?: string | null,
): void {
  const detailValue = typeof detail === 'string' || detail == null ? detail : null;
  const usageValueForLine = usage ?? (detail && typeof detail === 'object' ? detail : null);
  const line = {
    kind: 'result',
    asset_key: assetKey,
    outcome,
    cost_usd: costUsd,
    ...(usageValueForLine ? { usage: usageValueForLine } : {}),
    ...(outcome.startsWith('failed:') || detailValue != null
      ? { detail: String(detailValue ?? 'unknown failure').slice(0, 500) }
      : {}),
    normalised: normalised ?? [],
    ...(repairAttempts && repairAttempts > 0 ? { repair_attempts: repairAttempts } : {}),
    ...(repairReason != null ? { repair_reason: repairReasonValue(repairReason) } : {}),
    ...(retryReason != null ? { retry_reason: repairReasonValue(retryReason) } : {}),
    timestamp: new Date(configuredNow()).toISOString(),
  };
  const filePath = tasteAttemptsPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(line)}\n`, 'utf8');
}

export function reconcileAttempts(): AttemptsReconciliation {
  const outcomeUnknown: string[] = [];
  const unknownSet = new Set<string>();
  const failureCounts = new Map<string, number>();
  const pending = new Map<string, number>();
  const filePath = tasteAttemptsPath();
  if (!fs.existsSync(filePath)) return { outcomeUnknown, failureCounts };

  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const entry = parsed as Record<string, unknown>;
    const kind = stringValue(entry.kind);
    const key = stringValue(entry.asset_key ?? entry.assetKey);
    if (!key) continue;
    if (kind === 'attempt') {
      pending.set(key, (pending.get(key) ?? 0) + 1);
      continue;
    }
    if (kind !== 'result') continue;
    const waiting = pending.get(key) ?? 0;
    if (waiting > 0) {
      if (waiting === 1) pending.delete(key);
      else pending.set(key, waiting - 1);
    }
    const outcome = stringValue(entry.outcome) ?? '';
    if (outcome === 'failed' || outcome.startsWith('failed:')) {
      failureCounts.set(key, (failureCounts.get(key) ?? 0) + 1);
    }
  }
  for (const key of pending.keys()) {
    if (!unknownSet.has(key)) {
      unknownSet.add(key);
      outcomeUnknown.push(key);
    }
  }
  return { outcomeUnknown, failureCounts };
}

function sanitizeTasteQuery(query: string): string {
  const trimmed = query.trim();
  if (!trimmed) return trimmed;
  if (!/[\\*{}:^"()+]/.test(trimmed) && !/(^|\s)-\S/.test(trimmed) && !/(^|\s)(AND|OR|NOT|NEAR)(\s|$)/i.test(trimmed)) return trimmed;
  return trimmed.split(/\s+/).map((term) => `"${term.replaceAll('"', '')}"`).join(' ');
}

/** Search the taste-only FTS table; U8 merges these rows with the prose FTS. */
export async function searchTasteFts(query: string, limit = 100): Promise<TasteSearchResult[]> {
  const { db } = await dbForRead();
  ensureTasteSchema(db);
  const table = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='bookmarks_taste_fts'");
  if (!table.length || !table[0].values.length || !query.trim()) return [];
  const rows = db.exec(
    `SELECT b.rowid, b.id, b.url, b.text, b.author_handle, b.author_name, b.posted_at,
            bm25(bookmarks_taste_fts) AS score
     FROM bookmarks_taste_fts
     JOIN bookmarks b ON b.rowid = bookmarks_taste_fts.rowid
     WHERE bookmarks_taste_fts MATCH ?
     ORDER BY score ASC
     LIMIT ?`,
    [sanitizeTasteQuery(query), limit],
  );
  return (rows[0]?.values ?? []).map((row) => ({
    rowid: Number(row[0]),
    id: String(row[1]),
    url: String(row[2]),
    text: String(row[3] ?? ''),
    authorHandle: stringValue(row[4]) ?? undefined,
    authorName: stringValue(row[5]) ?? undefined,
    postedAt: stringValue(row[6]),
    score: Number(row[7] ?? 0),
  }));
}
