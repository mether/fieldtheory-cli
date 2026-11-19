import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { SnapSave } from './digest.js';
import type { DigestView } from './digest-view.js';
import { dayChart, esc, mapList, mapSvg, snippet } from './digest-svg.js';

// A static page opened from disk: pictures load straight from ft's media folder by file URL.
// Agent words are escaped like any other text; only the snapshot supplies links and numbers.

const day = (iso: string, year = true) => new Date(iso).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}) });
const n = (x: number) => x.toLocaleString('en-AU');
const who = (s: SnapSave) => (s.author ? `@${esc(s.author)}` : 'a post');
const postLink = (s: SnapSave, text?: string) => `<a class="kbg-link" href="${esc(s.link)}" target="_blank" rel="noopener">${text ?? who(s)}</a>`;

function threadBlock(v: DigestView, t: DigestView['threads'][number], mediaDir: string): string {
  const shots = t.picks.map((p) => p.save).filter((s) => s.image).slice(0, 2)
    .map((s) => `<img src="${pathToFileURL(path.join(mediaDir, s.image!)).href}" alt="Picture from ${who(s)}" loading="lazy">`).join('');
  const older = t.older.length === 0 ? '' : `<span class="kbg-meta">Closest older saves: ${t.older.map((o) =>
    `<a class="kbg-link" href="https://x.com/i/status/${esc(o.id)}" target="_blank" rel="noopener">@${esc(o.author ?? 'unknown')}</a>${o.posted ? ` (${new Date(o.posted).toLocaleDateString('en-AU', { month: 'short', year: 'numeric' })})` : ''}`).join(', ')}</span>`;
  return `<li class="kbg-custom-thread">
    <div class="kbg-stack" data-gap="4">
      <span class="kbg-label"><span class="kbg-swatch kbg-series-${t.n}"></span>Thread ${t.n} · ${n(t.saves.length)} saves · ${t.groups.map((g) => esc(g.name)).join(', ')}</span>
      <h3 class="kbg-heading-20">${esc(t.title)}</h3>
      <p>${esc(t.summary)}</p>
      <div class="kbg-custom-meta">${older}</div>
      <ul class="kbg-custom-posts">${t.picks.map((p) => `<li>${postLink(p.save, `${who(p.save)}: ${esc(snippet(p.save))}`)}<p class="kbg-caption">${esc(p.note)}</p></li>`).join('')}</ul>
    </div>
    ${shots ? `<div class="kbg-custom-shots" data-count="${Math.min(2, t.picks.filter((p) => p.save.image).length)}">${shots}</div>` : '<div></div>'}
  </li>`;
}

export function digestPage(v: DigestView, mediaDir: string): string {
  const { snap, words, stats } = v;
  const week = `${day(snap.week.start, false)} to ${day(new Date(Date.parse(snap.week.end) - 1).toISOString())}`;
  const coverage = snap.coverage === 'none'
    ? `<p class="kbg-note">Trove has no save dates for this week. They start on ${snap.recordedFrom ? day(snap.recordedFrom) : 'the first sync'}.</p>`
    : snap.coverage === 'partial' && snap.recordedFrom ? `<p class="kbg-note">Partial week: save dates start on ${day(snap.recordedFrom)}.</p>` : '';

  const apply = v.apply.length === 0 ? '' : `
    <section class="kbg-section" aria-labelledby="apply">
      <div class="kbg-stack" data-gap="6">
        <h2 class="kbg-heading-24" id="apply">Apply this week</h2>
        <div><ol class="kbg-custom-apply">${v.apply.map((a) => `<li>
          <h3 class="kbg-heading-16">${esc(a.title)}</h3>
          <p>${esc(a.body)}</p>
          <p class="kbg-meta">For ${esc(a.source)}${a.posts.length ? ` · from ${a.posts.map((s) => postLink(s)).join(', ')}` : ''}</p>
        </li>`).join('')}</ol></div>
      </div>
    </section>`;

  const tries = v.tries.length === 0 ? '' : `
    <section class="kbg-section" aria-labelledby="try">
      <div class="kbg-stack" data-gap="6">
        <h2 class="kbg-heading-24" id="try">Try</h2>
        <div class="kbg-table-wrap"><table><thead><tr><th scope="col">What</th><th scope="col">Why it fits you</th><th scope="col">From</th></tr></thead><tbody>
        ${v.tries.map((t) => `<tr><td><a class="kbg-link" href="${esc(t.url)}" target="_blank" rel="noopener">${esc(t.what)}</a></td><td>${esc(t.why)}</td><td>${postLink(t.save)}</td></tr>`).join('')}
        </tbody></table></div>
      </div>
    </section>`;

  const reads = v.articles.length === 0 ? '' : `
    <section class="kbg-section" aria-labelledby="read">
      <div class="kbg-stack" data-gap="6">
        <h2 class="kbg-heading-24" id="read">Read later · ${n(stats.readMinutes)} min in total (e)</h2>
        <div class="kbg-table-wrap" data-numeric-col="3"><table><thead><tr><th scope="col">Article</th><th scope="col">Thread</th><th scope="col">Minutes (e)</th></tr></thead><tbody>
        ${v.articles.map((a) => `<tr><td>${postLink(a.save, esc(a.title))} <span class="kbg-meta">${who(a.save)}</span></td><td>${a.thread ?? ''}</td><td class="kbg-numeric">${a.minutes}</td></tr>`).join('')}
        </tbody></table></div>
      </div>
    </section>`;

  const slop = v.slop.length === 0 ? '' : `
    <section class="kbg-section" aria-labelledby="slop">
      <div class="kbg-stack" data-gap="6">
        <h2 class="kbg-heading-24" id="slop">Check before you trust</h2>
        <div><ul class="kbg-custom-posts">${v.slop.map((s) => `<li>${postLink(s.save)}<p class="kbg-caption">${esc(s.why)}</p></li>`).join('')}</ul></div>
      </div>
    </section>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Week of ${esc(day(snap.week.start))} · Trove digest</title>
<link rel="stylesheet" href="https://design.kasada.dev/kasada-brand.css">
<style>
  .kbg-custom-page { display: grid; gap: var(--kbg-space-16); }
  .kbg-custom-apply { margin: 0; padding-inline-start: var(--kbg-space-5); display: grid; gap: var(--kbg-space-8);
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr)); }
  .kbg-custom-apply > li { display: grid; gap: var(--kbg-space-2); align-content: start; }
  .kbg-custom-apply p { margin: 0; }
  .kbg-custom-glance { display: grid; gap: var(--kbg-space-12); grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); align-items: start; }
  .kbg-custom-threads { list-style: none; margin: 0; padding: 0; display: grid; gap: var(--kbg-space-16); }
  .kbg-custom-thread { display: grid; gap: var(--kbg-space-8); grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); align-items: start; }
  .kbg-custom-thread p { margin: 0; }
  .kbg-custom-shots { display: grid; gap: var(--kbg-space-3); }
  .kbg-custom-shots img { display: block; width: 100%; max-height: 280px; object-fit: cover; border-radius: var(--kbg-radius); border: 1px solid var(--kbg-border-subtle); }
  .kbg-custom-posts { list-style: none; margin: 0; padding: 0; display: grid; gap: var(--kbg-space-4); }
  .kbg-custom-posts li { display: grid; gap: var(--kbg-space-1); }
  .kbg-custom-posts p { margin: 0; }
  .kbg-custom-meta { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--kbg-space-2) var(--kbg-space-3); }
  .kbg-custom-map a:focus-visible circle { outline: 2px solid var(--kbg-focus); }
  .kbg-custom-maplist { list-style: none; }
  .kbg-custom-maplist summary { cursor: pointer; font-weight: 500; }
  .kbg-custom-maplist, .kbg-custom-maplist ul { margin: 0; padding-inline-start: var(--kbg-space-5); display: grid; gap: var(--kbg-space-2); }
  .kbg-custom-mapwide { display: block; }
  .kbg-custom-mapnarrow { display: none; }
  .kbg-custom-theme { display: flex; gap: var(--kbg-space-2); }
  @media (max-width: 760px) {
    .kbg-custom-glance, .kbg-custom-thread { grid-template-columns: 1fr; }
    .kbg-custom-mapwide { display: none; }
    .kbg-custom-mapnarrow { display: block; }
  }
</style>
</head>
<body class="kbg-report" data-theme="light">
<div class="kbg-shell">
  <header class="kbg-header">
    <div class="kbg-identity"><img src="https://design.kasada.dev/brand/kasada-logo.svg" alt="Kasada"></div>
    <div class="kbg-custom-theme" id="theme" role="group" aria-label="Theme">
      <button class="kbg-button" data-variant="tertiary" data-value="light" aria-pressed="true">Light</button>
      <button class="kbg-button" data-variant="tertiary" data-value="dark" aria-pressed="false">Dark</button>
    </div>
  </header>
  <main class="kbg-custom-page">
    <section class="kbg-section">
      <div class="kbg-stack" data-gap="8">
        <div class="kbg-stack" data-gap="4">
          <span class="kbg-label">Trove weekly digest · ${esc(week)}</span>
          <h1 class="kbg-title">${esc(words.headline)}</h1>
          <p class="kbg-lede">${esc(words.lede)}</p>
          ${coverage}
        </div>
        <dl class="kbg-stat-strip">
          <div class="kbg-stat"><dt class="kbg-stat-label">X saves</dt><dd class="kbg-stat-value kbg-numeric">${n(stats.saves)}</dd><dd class="kbg-stat-detail">${n(stats.inThreads)} in ${v.threads.length} ${v.threads.length === 1 ? 'thread' : 'threads'}</dd></div>
          <div class="kbg-stat"><dt class="kbg-stat-label">Articles</dt><dd class="kbg-stat-value kbg-numeric">${n(stats.articles)}</dd><dd class="kbg-stat-detail">${n(stats.readMinutes)} min to read (e)</dd></div>
          <div class="kbg-stat"><dt class="kbg-stat-label">New people</dt><dd class="kbg-stat-value kbg-numeric">${n(stats.newPeople)}</dd><dd class="kbg-stat-detail">2 or more saves, none before</dd></div>
          <div class="kbg-stat"><dt class="kbg-stat-label">Notes created</dt><dd class="kbg-stat-value kbg-numeric">${n(stats.notes)}</dd><dd class="kbg-stat-detail">count only</dd></div>
        </dl>
      </div>
    </section>
    ${apply}
    <section class="kbg-section" aria-labelledby="glance">
      <div class="kbg-stack" data-gap="6">
        <h2 class="kbg-heading-24" id="glance">The week at a glance</h2>
        <div class="kbg-custom-glance">
          ${dayChart(v)}
          <div class="kbg-stack" data-gap="3">
            <h3 class="kbg-heading-16">People you saved from most</h3>
            <ul class="kbg-bar-list">${v.authors.map((a) => `<li class="kbg-bar"><span class="kbg-bar-label"><a class="kbg-link" href="https://x.com/${esc(a.handle)}" target="_blank" rel="noopener">@${esc(a.handle)}</a>${a.before === 0 ? ' · new' : ''}</span><span class="kbg-bar-value kbg-numeric">${a.saves}</span>
              <span class="kbg-bar-track"><span class="kbg-bar-fill" style="inline-size:${((100 * a.saves) / Math.max(1, v.authors[0]?.saves ?? 1)).toFixed(1)}%"></span></span>${a.note ? `<span class="kbg-meta">${esc(a.note)}</span>` : ''}</li>`).join('')}</ul>
          </div>
        </div>
      </div>
    </section>
    <section class="kbg-section" aria-labelledby="map">
      <div class="kbg-stack" data-gap="6">
        <h2 class="kbg-heading-24" id="map">Map of the week</h2>
        <p class="kbg-caption">Each dot is one post: point at it to read it, click to open it on X.</p>
        <div class="kbg-custom-mapwide">${mapSvg(v)}</div>
        <div class="kbg-custom-mapnarrow">${mapList(v)}</div>
      </div>
    </section>
    <section class="kbg-section" aria-labelledby="threads">
      <div class="kbg-stack" data-gap="8">
        <h2 class="kbg-heading-24" id="threads">The threads</h2>
        <div><ol class="kbg-custom-threads">${v.threads.map((t) => threadBlock(v, t, mediaDir)).join('')}</ol></div>
      </div>
    </section>
    ${tries}
    ${reads}
    ${slop}
  </main>
  <footer class="kbg-footer">
    <img src="https://design.kasada.dev/brand/kasada-logomark.svg" alt="">
    <span class="kbg-meta">Made on this Mac from Trove · ${esc(day(snap.made))} · words by an agent that read the posts</span>
  </footer>
</div>
<script>
function setTheme(t) {
  document.body.dataset.theme = t;
  for (const b of document.querySelectorAll('#theme button')) b.setAttribute('aria-pressed', String(b.dataset.value === t));
  try { localStorage.setItem('trove-review-theme', t); } catch {}
}
document.getElementById('theme').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setTheme(b.dataset.value); });
try { setTheme(localStorage.getItem('trove-review-theme') === 'dark' ? 'dark' : 'light'); } catch {}
</script>
</body>
</html>`;
}
