import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Command } from 'commander';
import { bookmarkMediaDir, twitterBookmarksCachePath, twitterBookmarksIndexPath } from '../paths.js';
import { openTroveDb, troveDbPath } from './db.js';
import { readFtSaves } from './ft-source.js';
import { fetchArticles, readArticleWithXs } from './articles.js';
import { embedPending, embedQuery, startEmbedServer } from './embed.js';
import { findComponents } from './find.js';
import { NOTE_URL, setLike } from './likes.js';
import { logMiss, missesPath } from './misses.js';
import { searchItems } from './search.js';
import { startReviewServer } from './review-server.js';
import { runSuggestions } from './suggest.js';
import { claudeJudge } from './suggest-judge.js';
import { buildSnapshot, ftMeta, localWeek, type Snapshot } from './digest.js';
import { digestView } from './digest-view.js';
import { parseWords } from './digest-words.js';
import { digestPage } from './digest-page.js';
import { mediaIndex } from './review.js';
import { importSaves } from './import.js';
import { importCurateLabels, readCurateDecisions } from './mack-taste.js';
import { readAppleNotes } from './notes-source.js';

type SafeAction = (fn: (...args: any[]) => Promise<void>) => (...args: any[]) => Promise<void>;

const SOURCES = ['x', 'notes'] as const;
type Source = (typeof SOURCES)[number];

const CURATE_DECISIONS = path.join(os.homedir(), 'projects', 'mack-taste', 'curate-decisions.json');

export function registerTroveCommands(program: Command, safe: SafeAction): void {
  const trove = program.command('trove').description(`Trove: saves, design systems and their components (${troveDbPath()})`);

  trove
    .command('import')
    .description('Import saves into Trove. Sources: x (synced bookmarks and mack-taste labels), notes (Apple Notes). Default: both')
    .argument('[sources...]', 'x, notes')
    .action(safe(async (sources: string[]) => {
      const chosen = sources.length > 0 ? sources : [...SOURCES];
      const unknown = chosen.filter((s) => !SOURCES.includes(s as Source));
      if (unknown.length > 0) throw new Error(`unknown source: ${unknown.join(', ')} (use ${SOURCES.join(', ')})`);
      const db = openTroveDb();
      for (const source of chosen as Source[]) {
        const started = Date.now();
        const stats = await importSaves(db, source === 'x' ? readFtSaves(twitterBookmarksCachePath()) : readAppleNotes());
        const labels = source === 'x' && fs.existsSync(CURATE_DECISIONS) ? importCurateLabels(db, readCurateDecisions(CURATE_DECISIONS)) : 0;
        console.log(`trove ${source}: ${stats.newSaves} new of ${stats.saves} saves, ${stats.designSystems} design systems${labels ? `, ${labels} new labels` : ''} (${Date.now() - started} ms)`);
      }
    }));

  trove
    .command('articles')
    .description('Fetch the text of saved X articles with the xs CLI (read-only; uses X\'s TweetDetail budget)')
    .option('--limit <n>', 'most articles to fetch this run', '1000')
    .action(safe(async (options: { limit: string }) => {
      const stats = await fetchArticles(openTroveDb(), readArticleWithXs, Number(options.limit));
      console.log(`trove articles: ${stats.fetched} fetched, ${stats.empty} without an article, ${stats.failed} failed, ${stats.left} left${stats.stoppedBy ? ` (stopped: ${stats.stoppedBy})` : ''}`);
    }));

  trove
    .command('embed')
    .description('Make a local text vector for each new or changed save (llama.cpp, nothing leaves the machine)')
    .action(safe(async () => {
      const started = Date.now();
      const server = await startEmbedServer();
      try {
        const stats = await embedPending(openTroveDb(), server.embed);
        console.log(`trove embed: ${stats.embedded} embedded, ${stats.current} already current (${Date.now() - started} ms)`);
      } finally {
        server.stop();
      }
    }));

  trove
    .command('search')
    .description('Search saves by meaning and by words: X bookmarks and Apple Notes')
    .argument('<query...>')
    .option('--limit <n>', 'results', '10')
    .option('--json', 'JSON output')
    .option('--words-only', 'skip the vector lane (no model needed)')
    .action(safe(async (query: string[], options: { limit: string; json?: boolean; wordsOnly?: boolean }) => {
      const text = query.join(' ');
      let vector: Float32Array | null = null;
      let note = '';
      if (!options.wordsOnly) {
        try {
          vector = await embedQuery(text);
        } catch (error) {
          note = `vector lane off: ${(error as Error).message.split('\n')[0]}`;
        }
      }
      const hits = searchItems(openTroveDb(), text, vector, Number(options.limit));
      if (options.json) {
        const files = fs.existsSync(bookmarkMediaDir()) ? fs.readdirSync(bookmarkMediaDir()) : [];
        const withMedia = hits.map((h) => ({
          ...h,
          link: h.source === 'x' ? `https://x.com/i/status/${h.sourceId}` : `${NOTE_URL}${h.sourceId}`,
          media: h.source === 'x' ? files.filter((f) => f.startsWith(`${h.sourceId}-`)).map((f) => path.join(bookmarkMediaDir(), f)) : [],
        }));
        console.log(JSON.stringify({ query: text, vectorLane: vector !== null, note: note || undefined, hits: withMedia }, null, 1));
        return;
      }
      if (note) console.error(note);
      for (const [i, h] of hits.entries()) {
        const where = h.source === 'x' ? `https://x.com/i/status/${h.sourceId}` : `${h.source}:${h.sourceId}`;
        console.log(`${String(i + 1).padStart(2)}. ${h.author && h.source === 'x' ? `@${h.author} ` : ''}${h.text.replace(/\s+/g, ' ').slice(0, 140)}\n    ${where}`);
      }
    }));

  trove
    .command('like')
    .description('Like saves, components or design systems by URL (X post, registry item, site, or trove://apple-notes/<id>)')
    .argument('<urls...>')
    .option('--note <text>', 'why you like it, kept with the like')
    .option('--unlike', 'take the like back')
    .option('--json', 'JSON output')
    .action(safe(async (urls: string[], options: { note?: string; unlike?: boolean; json?: boolean }) => {
      const db = openTroveDb();
      const results = urls.map((url) => setLike(db, url, options.unlike ? 'unlike' : 'like', options.note ?? null));
      if (options.json) {
        console.log(JSON.stringify(results, null, 1));
        return;
      }
      for (const r of results) console.log(`${r.outcome.padEnd(12)} ${r.target?.label ?? r.url}`);
    }));

  trove
    .command('review')
    .description('Open a local page to mark saves and design systems: Like, Stale, or Sloppy but useful')
    .option('--port <n>', 'port on 127.0.0.1 (default: any free port)')
    .option('--no-open', 'print the address instead of opening the browser')
    .action(safe(async (options: { port?: string; open: boolean }) => {
      const db = openTroveDb();
      const server = await startReviewServer({
        db,
        mediaDir: bookmarkMediaDir(),
        previewsDir: path.join(path.dirname(troveDbPath()), 'previews'),
        port: options.port ? Number(options.port) : undefined,
      });
      console.log(`Review page: ${server.url}\nPress Ctrl+C to stop.`);
      if (options.open) spawn('open', [server.url], { stdio: 'ignore', detached: true }).unref();
      await new Promise<void>((resolve) => process.once('SIGINT', () => void server.close().then(resolve)));
    }));

  trove
    .command('suggest')
    .description('Suggest stale and slop flags on X saves for you to confirm on the review page; sends post text to a model')
    .option('--kind <kind>', 'slop, stale or both', 'both')
    .option('--model <model>', 'Claude model for claude -p', 'haiku')
    .option('--limit <n>', 'judge at most this many saves per kind')
    .option('--parallel <n>', 'batches at once', '4')
    .action(safe(async (options: { kind: string; model: string; limit?: string; parallel: string }) => {
      if (!['slop', 'stale', 'both'].includes(options.kind)) throw new Error('--kind must be slop, stale or both');
      if (!/^[a-z0-9.-]+$/.test(options.model)) throw new Error('--model must be a model name such as haiku');
      const db = openTroveDb();
      const judge = claudeJudge(options.model);
      for (const kind of options.kind === 'both' ? (['stale', 'slop'] as const) : [options.kind as 'slop' | 'stale']) {
        const r = await runSuggestions(db, kind, judge, {
          method: `${options.model}/v1`,
          limit: options.limit ? Number(options.limit) : undefined,
          parallel: Math.max(1, Math.min(8, Number(options.parallel) || 4)),
          progress: (done, total) => process.stderr.write(`\r${kind}: ${done}/${total}`),
        });
        process.stderr.write('\n');
        console.log(`${kind}: judged ${r.judged}, suggested ${r.flagged}${r.failedBatches ? `, ${r.failedBatches} batches failed (run again to retry): ${r.firstError}` : ''}`);
      }
      console.log('Confirm or reject them on the review page: ft trove review');
    }));

  trove
    .command('digest')
    .description('Weekly digest, in two steps: write the week\'s data for an agent, then --write its words as a page')
    .option('--week <which>', 'this or last', 'this')
    .option('--write <words>', 'render the page from an agent\'s words JSON and the saved data for its week')
    .option('--no-open', 'print the file path instead of opening it')
    .action(safe(async (options: { week: string; write?: string; open: boolean }) => {
      const dir = path.join(path.dirname(troveDbPath()), 'digests');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (options.write) {
        const raw = JSON.parse(fs.readFileSync(options.write, 'utf8')) as { week?: unknown };
        const snapFile = path.join(dir, `week-${String(raw.week)}.json`);
        if (!fs.existsSync(snapFile)) throw new Error(`no data for week ${String(raw.week)}: run ft trove digest first`);
        const snap = JSON.parse(fs.readFileSync(snapFile, 'utf8')) as Snapshot;
        const file = path.join(dir, `week-${snap.week.monday}.html`);
        fs.writeFileSync(file, digestPage(digestView(snap, parseWords(raw, snap)), bookmarkMediaDir()), { mode: 0o600 });
        console.log(file);
        if (options.open) spawn('open', [file], { stdio: 'ignore', detached: true }).unref();
        return;
      }
      if (options.week !== 'this' && options.week !== 'last') throw new Error('--week must be this or last');
      const snap = buildSnapshot(openTroveDb(), localWeek(new Date(), options.week === 'last' ? 1 : 0), mediaIndex(bookmarkMediaDir()), ftMeta(twitterBookmarksIndexPath()));
      const file = path.join(dir, `week-${snap.week.monday}.json`);
      fs.writeFileSync(file, JSON.stringify(snap, null, 1), { mode: 0o600 });
      console.log(`${snap.saves.length} saves in ${snap.groups.length} groups, ${snap.notes} notes, coverage ${snap.coverage}\n${file}`);
      console.log('Next: an agent writes the words (see the trove skill), then: ft trove digest --write <words.json>');
    }));

  trove
    .command('miss')
    .description('Log a search that did not find what Mack meant, for the next search test set')
    .argument('<query...>', 'the words that were searched')
    .option('--found <url>', 'the save that was meant, when it was found another way')
    .option('--note <text>', 'why it missed, if known')
    .action(safe(async (query: string[], options: { found?: string; note?: string }) => {
      logMiss(query.join(' '), options.found ?? null, options.note ?? null);
      console.log(`logged to ${missesPath()}`);
    }));

  trove
    .command('find')
    .description('Design systems that have a component: a kind ("badge", "date picker") or any words')
    .argument('<query...>')
    .option('--per-system <n>', 'items shown per system', '3')
    .option('--json', 'JSON output')
    .action(safe(async (query: string[], options: { perSystem: string; json?: boolean }) => {
      const text = query.join(' ');
      const systems = findComponents(openTroveDb(), text, Number(options.perSystem));
      if (options.json) {
        console.log(JSON.stringify(systems, null, 1));
        return;
      }
      console.log(`${systems.length} systems have "${text}"\n`);
      for (const s of systems) {
        console.log(`${s.key}  (${s.saves} saves)`);
        for (const c of s.components) {
          console.log(`  ${c.name.padEnd(28)} ${c.itemUrl ? `pnpm dlx shadcn@latest add ${c.itemUrl}` : '(no verified install link)'}`);
        }
      }
    }));
}
