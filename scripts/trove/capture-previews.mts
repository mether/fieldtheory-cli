// Captures a preview for each design system on the shelf. Run: TROVE_DB=<path> tsx scripts/trove/capture-previews.mts
// Needs agent-browser (screenshots) and gh (repo homepages). A preview already on disk is kept.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { openTroveDb } from '../../src/trove/db.ts';
import { pageStatus, previewTarget, recordPreview, shelfResources, type PreviewStatus } from '../../src/trove/previews.ts';

const db = openTroveDb(process.env.TROVE_DB!);
const dir = path.join(path.dirname(process.env.TROVE_DB!), 'previews');
fs.mkdirSync(dir, { recursive: true });
const S = ['--session', 'trove-prev'];
const ab = (...args: string[]) => execFileSync('agent-browser', [...S, ...args], { encoding: 'utf8', timeout: 45000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

ab('set', 'viewport', '1280', '800');
const counts: Record<string, number> = {};
for (const r of shelfResources(db)) {
  let homepage: string | undefined;
  const repo = /^github\.com\/(.+)$/.exec(r.key)?.[1];
  if (repo) {
    try { homepage = execFileSync('gh', ['api', `repos/${repo}`, '--jq', '.homepage // ""'], { encoding: 'utf8' }).trim(); } catch { homepage = ''; }
  }
  const t = previewTarget(r.id, r.key, homepage);
  const out = path.join(dir, t.file);
  if (fs.existsSync(out)) { counts.skipped = (counts.skipped ?? 0) + 1; continue; }
  let status: PreviewStatus = 'ok';
  let finalUrl = t.url;
  try {
    if (t.method === 'github-card') {
      execFileSync('curl', ['-sfL', '--max-time', '30', '-o', out, t.url]);
    } else {
      ab('open', t.url);
      try { ab('wait', '--load', 'networkidle'); } catch { /* slow pages still get a shot */ }
      ab('wait', '1500');
      const title = ab('get', 'title');
      finalUrl = ab('get', 'url');
      ab('screenshot', out);
      status = pageStatus(title, ab('eval', 'document.body.innerText.slice(0, 400)'));
    }
  } catch {
    status = 'dead';
  }
  recordPreview(db, r.id, { status, url: finalUrl, file: fs.existsSync(out) ? t.file : undefined, capturedAt: new Date().toISOString() });
  counts[status] = (counts[status] ?? 0) + 1;
  console.log(status.padEnd(8), t.method.padEnd(12), r.key, finalUrl !== t.url ? `-> ${finalUrl}` : '');
}
ab('close');
console.log(JSON.stringify(counts));
