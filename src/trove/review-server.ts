import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { type CardQuery, type Mark, mediaIndex, reviewCards, setMark } from './review.js';
import { reviewPage } from './review-page.js';
import { ensurePerson, HANDLE, rankPeople, recentPostsReader } from './people.js';
import { decideSuggestion, listSuggestions } from './suggest.js';

// Binds to 127.0.0.1 only. Every request needs the per-run token and a loopback Host header,
// so another site open in the browser cannot write marks (DNS rebinding, cross-site forms).

export interface ReviewServer { url: string; close: () => Promise<void> }

const TYPES: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.mp4': 'video/mp4', '.webp': 'image/webp' };
const MARKS = new Set<Mark>(['like', 'stale', 'sloppy', 'trusted']);

export async function startReviewServer(opts: { db: DatabaseSync; mediaDir: string; previewsDir: string; peopleCacheDir?: string; recentPosts?: ReturnType<typeof recentPostsReader>; port?: number; token?: string }): Promise<ReviewServer> {
  const token = opts.token ?? crypto.randomBytes(16).toString('hex');
  const media = mediaIndex(opts.mediaDir);
  const recentPosts = opts.recentPosts ?? recentPostsReader(opts.peopleCacheDir ?? path.join(path.dirname(opts.previewsDir), 'people'));
  const server = http.createServer((req, res) => {
    try {
      handle(req, res);
    } catch (error) {
      send(res, 500, { error: (error as Error).message });
    }
  });

  function handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const port = (server.address() as { port: number }).port;
    if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) return send(res, 403, { error: 'wrong host' });
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const presented = url.searchParams.get('t') ?? req.headers['x-trove-token'];
    if (presented !== token) return send(res, 403, { error: 'missing or wrong token' });

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return void res.end(reviewPage(token));
    }
    if (req.method === 'GET' && url.pathname === '/api/cards') {
      const q: CardQuery = {
        type: url.searchParams.get('type') === 'system' ? 'system' : 'save',
        show: (['unreviewed', 'liked', 'stale', 'sloppy', 'all'].includes(url.searchParams.get('show') ?? '') ? url.searchParams.get('show') : 'unreviewed') as CardQuery['show'],
        order: url.searchParams.get('order') === 'oldest' ? 'oldest' : 'newest',
        offset: Math.max(0, Number(url.searchParams.get('offset')) || 0),
        limit: Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 40)),
      };
      return send(res, 200, reviewCards(opts.db, q, media, opts.previewsDir));
    }
    if (req.method === 'GET' && url.pathname === '/api/people') {
      const people = rankPeople(opts.db, media);
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 40));
      return send(res, 200, { total: people.length, trusted: people.filter((p) => p.trusted).length, people: people.slice(offset, offset + limit) });
    }
    if (req.method === 'GET' && url.pathname === '/api/people/recent') {
      const handle = url.searchParams.get('handle') ?? '';
      if (!HANDLE.test(handle)) return send(res, 400, { error: 'expected ?handle=<X handle>' });
      recentPosts(handle).then((r) => send(res, 200, r), (error: Error) => send(res, 502, { error: error.message }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/suggestions') {
      const kind = url.searchParams.get('kind');
      return send(res, 200, listSuggestions(opts.db, media, {
        status: url.searchParams.get('status') === 'answered' ? 'answered' : 'open',
        kind: kind === 'stale' || kind === 'slop' ? kind : undefined,
        after: url.searchParams.get('after') ?? undefined,
        limit: Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 40)),
      }));
    }
    if (req.method === 'POST' && url.pathname === '/api/suggestion') {
      return readJson(req, res, (input) => {
        const { key, kind, decision } = input as { key?: unknown; kind?: unknown; decision?: unknown };
        if (typeof key !== 'string' || (kind !== 'stale' && kind !== 'slop') || (decision !== 'confirm' && decision !== 'reject')) {
          return send(res, 400, { error: 'expected {key, kind: stale|slop, decision: confirm|reject}' });
        }
        send(res, 200, decideSuggestion(opts.db, key, kind, decision));
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/mark') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; if (body.length > 4096) req.destroy(); });
      req.on('end', () => {
        try {
          const input = JSON.parse(body) as { kind?: string; key?: string; mark?: string; on?: boolean };
          if ((input.kind !== 'item' && input.kind !== 'resource') || typeof input.key !== 'string' || !MARKS.has(input.mark as Mark) || typeof input.on !== 'boolean') {
            return send(res, 400, { error: 'expected {kind, key, mark, on}' });
          }
          const key = input.mark === 'trusted' ? ensurePerson(opts.db, input.key) : input.key;
          send(res, 200, setMark(opts.db, { kind: input.mark === 'trusted' ? 'resource' : input.kind, key }, input.mark as Mark, input.on));
        } catch (error) {
          send(res, 400, { error: (error as Error).message });
        }
      });
      return;
    }
    const file = /^\/media\/(save|system)\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && file) {
      const name = decodeURIComponent(file[2]);
      const dir = file[1] === 'save' ? opts.mediaDir : opts.previewsDir;
      const full = path.join(dir, path.basename(name));
      if (path.basename(name) !== name || !fs.existsSync(full)) return send(res, 404, { error: 'no such file' });
      res.writeHead(200, { 'content-type': TYPES[path.extname(full).toLowerCase()] ?? 'application/octet-stream', 'content-length': fs.statSync(full).size, 'cache-control': 'private, max-age=3600' });
      return void fs.createReadStream(full).pipe(res);
    }
    send(res, 404, { error: 'not found' });
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/?t=${token}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function readJson(req: http.IncomingMessage, res: http.ServerResponse, then: (input: unknown) => void): void {
  let body = '';
  req.on('data', (chunk) => { body += chunk; if (body.length > 4096) req.destroy(); });
  req.on('end', () => {
    try {
      then(JSON.parse(body));
    } catch (error) {
      send(res, 400, { error: (error as Error).message });
    }
  });
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
