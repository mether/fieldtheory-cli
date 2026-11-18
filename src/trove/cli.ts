import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Command } from 'commander';
import { twitterBookmarksCachePath } from '../paths.js';
import { openTroveDb, troveDbPath } from './db.js';
import { readFtSaves } from './ft-source.js';
import { findComponents } from './find.js';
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
