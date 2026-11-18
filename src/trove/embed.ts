import { spawn, execFile } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';

// Text vectors come from a local GGUF model run by llama.cpp (Homebrew `llama-server` and
// `llama-embedding`). Nothing leaves the machine: notes hold work content and secrets.

export const EMBED_MODEL = process.env.TROVE_EMBED_MODEL
  ?? path.join(os.homedir(), '.cache', 'qmd', 'models', 'hf_ggml-org_embeddinggemma-300M-Q8_0.gguf');

// embeddinggemma is trained with these task prefixes; queries and documents must use them.
export const queryText = (query: string): string => `task: search result | query: ${query}`;

export type Embed = (texts: string[]) => Promise<Float32Array[]>;

const BATCH = 32;

export function documentText(row: { author: string | null; text: string; quoted_text: string; article_text: string; links: string | null }): string {
  const body = `${row.text}\n${row.quoted_text}\n${row.article_text}`.trim().slice(0, 4000);
  return `title: ${row.author ? `@${row.author}` : 'none'} | text: ${body} ${(row.links ?? '').slice(0, 200)}`;
}

const hash = (text: string): string => crypto.createHash('sha1').update(text).digest('hex');

export function normalise(vector: number[]): Float32Array {
  const out = Float32Array.from(vector);
  const length = Math.hypot(...out) || 1;
  return out.map((v) => v / length);
}

export interface EmbedStats { embedded: number; current: number }

/** Embeds every save that has no vector or whose text changed since its vector was made. */
export async function embedPending(db: DatabaseSync, embed: Embed, model = path.basename(EMBED_MODEL)): Promise<EmbedStats> {
  const rows = db.prepare(`
    SELECT i.id, i.author, i.text, i.quoted_text, i.article_text, group_concat(ir.url, ' ') AS links, v.text_hash
    FROM items i LEFT JOIN item_resources ir ON ir.item_id = i.id LEFT JOIN item_vectors v ON v.item_id = i.id
    GROUP BY i.id ORDER BY i.id`).all() as Array<{ id: number; author: string | null; text: string; quoted_text: string; article_text: string; links: string | null; text_hash: string | null }>;
  const pending = rows.map((r) => ({ id: r.id, doc: documentText(r), old: r.text_hash }))
    .map((r) => ({ ...r, hash: hash(`${model}\n${r.doc}`) }))
    .filter((r) => r.hash !== r.old);
  const write = db.prepare('INSERT OR REPLACE INTO item_vectors (item_id, model, text_hash, vector) VALUES (?, ?, ?, ?)');
  for (let start = 0; start < pending.length; start += BATCH) {
    const batch = pending.slice(start, start + BATCH);
    const vectors = await embed(batch.map((r) => r.doc));
    db.exec('BEGIN');
    batch.forEach((r, i) => write.run(r.id, model, r.hash, new Uint8Array(vectors[i].buffer)));
    db.exec('COMMIT');
  }
  return { embedded: pending.length, current: rows.length - pending.length };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    }).on('error', reject);
  });
}

/** Starts a private llama-server for bulk embedding. Call stop() when done. */
export async function startEmbedServer(model = EMBED_MODEL): Promise<{ embed: Embed; stop: () => void }> {
  const port = await freePort();
  const child = spawn('llama-server', ['-m', model, '--embedding', '--pooling', 'mean', '-c', '16384', '-b', '16384', '-ub', '4096',
    '--parallel', '4', '--host', '127.0.0.1', '--port', String(port)], { stdio: 'ignore' });
  const failed = new Promise<never>((_, reject) => {
    child.once('error', (e) => reject(new Error(`llama-server could not start (${e.message}); install it with: brew install llama.cpp`)));
    child.once('exit', (code) => reject(new Error(`llama-server exited (${code}); check the model at ${model}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  const ready = (async () => {
    for (let i = 0; i < 120; i += 1) {
      const ok = await fetch(`${base}/health`).then((r) => r.ok).catch(() => false);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error('llama-server did not become ready in 60 s');
  })();
  try {
    await Promise.race([ready, failed]);
  } catch (error) {
    child.kill();
    throw error;
  }
  failed.catch(() => undefined);
  const post: Post = async (texts) => {
    const res = await fetch(`${base}/v1/embeddings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input: texts }) });
    const body = await res.json() as { data?: Array<{ index: number; embedding: number[] }>; error?: { message: string; n_prompt_tokens?: number; n_ctx?: number } };
    if (!res.ok || !body.data) return { error: { message: body.error?.message ?? `HTTP ${res.status}`, tokens: body.error?.n_prompt_tokens, limit: body.error?.n_ctx } };
    return { vectors: body.data.sort((a, b) => a.index - b.index).map((d) => normalise(d.embedding)) };
  };
  return { embed: fitting(post), stop: () => child.kill() };
}

export type Post = (texts: string[]) => Promise<{ vectors: Float32Array[] } | { error: { message: string; tokens?: number; limit?: number } }>;

/**
 * The model reads at most 2,048 tokens, and dense text (code, URLs, emoji) packs more tokens
 * per character than prose. When a batch fails, each text is sent alone and shortened in
 * proportion to its overrun until it fits.
 */
export function fitting(post: Post): Embed {
  return async (texts) => {
    const batch = await post(texts);
    if ('vectors' in batch) return batch.vectors;
    const out: Float32Array[] = [];
    for (let text of texts) {
      for (let attempt = 0; ; attempt += 1) {
        const one = await post([text]);
        if ('vectors' in one) { out.push(one.vectors[0]); break; }
        const { tokens, limit, message } = one.error;
        if (!tokens || !limit || attempt >= 4) throw new Error(`llama-server: ${message}`);
        text = text.slice(0, Math.floor(text.length * (limit / tokens) * 0.9));
      }
    }
    return out;
  };
}

/** One query vector from a cold start (about 0.7 s on an M-series Mac). */
export async function embedQuery(query: string, model = EMBED_MODEL): Promise<Float32Array> {
  const { stdout } = await promisify(execFile)('llama-embedding', ['-m', model, '--pooling', 'mean', '--embd-output-format', 'json', '-p', queryText(query)],
    { maxBuffer: 16 * 1024 * 1024 });
  const body = JSON.parse(stdout) as { data: Array<{ embedding: number[] }> };
  return normalise(body.data[0].embedding);
}
