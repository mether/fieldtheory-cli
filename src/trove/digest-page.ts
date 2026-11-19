import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Digest, Pick, Topic } from './digest.js';

// A static page opened from disk: pictures load straight from ft's media folder by file URL.

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
const day = (iso: string) => new Date(iso).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' });
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-AU')} ${n === 1 ? one : many}`;

function bars(title: string, items: Topic[], total: number): string {
  if (items.length === 0) return `<div class="kbg-stack" data-gap="3"><h3 class="kbg-heading-16">${title}</h3><p class="kbg-caption">No labelled saves.</p></div>`;
  const max = items[0].count;
  return `<div class="kbg-stack" data-gap="3"><h3 class="kbg-heading-16">${title}</h3><ul class="kbg-bar-list">${items.map((t) => `
    <li class="kbg-bar"><span class="kbg-bar-label">${esc(t.name)}</span><span class="kbg-bar-value kbg-numeric">${t.count} · ${Math.round((100 * t.count) / total)}%</span>
      <span class="kbg-bar-track"><span class="kbg-bar-fill" style="inline-size:${((100 * t.count) / max).toFixed(1)}%"></span></span></li>`).join('')}
  </ul></div>`;
}

function pickCard(p: Pick, mediaDir: string): string {
  const shown = p.media.slice(0, 2);
  const img = (f: string) => pathToFileURL(path.join(mediaDir, f)).href;
  const media = shown.map((m) => m.video
    ? `<video src="${img(m.file)}"${m.poster ? ` poster="${img(m.poster)}"` : ''} muted loop playsinline preload="none" controls aria-label="Video from the save"></video>`
    : `<img src="${img(m.file)}" alt="Image from the save" loading="lazy">`).join('');
  return `<li class="kbg-custom-card">
    ${media ? `<div class="kbg-custom-media" style="--n:${Math.max(1, shown.length)}">${media}</div>` : ''}
    <div class="kbg-custom-text">
      <a class="kbg-link" href="${esc(p.link)}" target="_blank" rel="noopener">${esc(p.author ? `@${p.author}` : 'Post')}</a>
      <p class="kbg-caption">${esc(p.text)}</p>
      ${p.liked ? '<span class="kbg-meta">Liked</span>' : ''}
    </div></li>`;
}

export function digestPage(d: Digest, mediaDir: string): string {
  const week = `${day(d.week.start)} to ${day(new Date(Date.parse(d.week.end) - 1).toISOString())}`;
  const lead = d.domains.slice(0, 2).map((t) => t.name);
  const coverage = d.coverage === 'none'
    ? `<p class="kbg-note">Trove has no save dates for this week. Save dates start on ${d.recordedFrom ? day(d.recordedFrom) : 'the first sync'}.</p>`
    : d.coverage === 'partial' && d.recordedFrom
      ? `<p class="kbg-note">This week is partial: save dates start on ${day(d.recordedFrom)}.</p>` : '';
  const people = d.people.length === 0 ? '<p class="kbg-caption">No one had 2 or more saves this week.</p>'
    : `<div class="kbg-table-wrap" data-numeric-col="2"><table><thead><tr><th scope="col">Person</th><th scope="col">Saves this week</th><th scope="col">Trusted source</th></tr></thead><tbody>${d.people.map((p) => `
      <tr><td><a class="kbg-link" href="https://x.com/${esc(p.handle)}" target="_blank" rel="noopener">@${esc(p.handle)}</a></td><td class="kbg-numeric">${p.saves}</td><td>${p.trusted ? 'Yes' : ''}</td></tr>`).join('')}
    </tbody></table></div>`;
  const liked = d.liked.length === 0
    ? '<p class="kbg-caption">You liked no saves this week. Mark saves with <code class="kbg-mono">ft trove review</code>.</p>'
    : `<div><ul class="kbg-custom-cards">${d.liked.map((p) => pickCard(p, mediaDir)).join('')}</ul></div>`;
  const trusted = d.trustedThisWeek.length ? `<p class="kbg-caption">New trusted sources: ${d.trustedThisWeek.map((h) => `@${esc(h)}`).join(', ')}.</p>` : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Week of ${esc(day(d.week.start))} · Trove digest</title>
<link rel="stylesheet" href="https://design.kasada.dev/kasada-brand.css">
<style>
  .kbg-custom-topics { display: grid; gap: var(--kbg-space-8); grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr)); }
  .kbg-custom-cards { list-style: none; margin: 0; padding: 0; display: grid; gap: var(--kbg-space-6);
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 280px), 1fr)); }
  .kbg-custom-card { display: grid; align-content: start; gap: var(--kbg-space-3); border: 1px solid var(--kbg-border-subtle);
    border-radius: var(--kbg-radius); padding: var(--kbg-space-3); background: var(--kbg-surface-primary); }
  .kbg-custom-media { display: grid; gap: var(--kbg-space-1); grid-template-columns: repeat(var(--n, 1), 1fr);
    border-radius: var(--kbg-radius-small); overflow: hidden; background: var(--kbg-surface-secondary); }
  .kbg-custom-media img, .kbg-custom-media video { display: block; width: 100%; height: 200px; object-fit: cover; }
  .kbg-custom-text { display: grid; gap: var(--kbg-space-1); overflow-wrap: anywhere; }
  .kbg-custom-text p { margin: 0; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
  .kbg-custom-theme { display: flex; gap: var(--kbg-space-2); }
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
  <main>
    <section class="kbg-section">
      <div class="kbg-stack" data-gap="6">
        <div class="kbg-stack" data-gap="2">
          <span class="kbg-label">Trove weekly digest · ${esc(week)}</span>
          <h1 class="kbg-title">${d.saves === 0 ? 'No saves recorded this week' : `You saved ${plural(d.saves, 'post')}${lead.length ? `, mostly ${esc(lead.join(' and '))}` : ''}`}</h1>
          ${coverage}
        </div>
        <dl class="kbg-stat-strip">
          <div class="kbg-stat"><dt class="kbg-stat-label">X saves</dt><dd class="kbg-stat-value kbg-numeric">${d.saves.toLocaleString('en-AU')}</dd></div>
          <div class="kbg-stat"><dt class="kbg-stat-label">People with 2 or more saves</dt><dd class="kbg-stat-value kbg-numeric">${d.people.length}</dd></div>
          <div class="kbg-stat"><dt class="kbg-stat-label">Notes created</dt><dd class="kbg-stat-value kbg-numeric">${d.notes.toLocaleString('en-AU')}</dd></div>
          <div class="kbg-stat"><dt class="kbg-stat-label">Liked this week</dt><dd class="kbg-stat-value kbg-numeric">${d.liked.length}</dd></div>
        </dl>
      </div>
    </section>
    <section class="kbg-section" aria-labelledby="topics">
      <h2 class="kbg-heading-20" id="topics">What you saved about</h2>
      <div class="kbg-custom-topics">${bars('Area of each save', d.domains, d.saves)}</div>
      ${d.estimatedAreas ? `<p class="kbg-caption">${d.estimatedAreas === d.saves ? `All ${d.saves} areas are` : `${plural(d.estimatedAreas, 'area')} of ${d.saves} are`} estimated: each comes from the 5 most similar older saves. In a test on 500 older saves, the estimate matched ft's own label 72% of the time.</p>` : ''}
    </section>
    <section class="kbg-section" aria-labelledby="picks">
      <h2 class="kbg-heading-20" id="picks">Newest saves with pictures</h2>
      ${d.picks.length ? `<div><ul class="kbg-custom-cards">${d.picks.map((p) => pickCard(p, mediaDir)).join('')}</ul></div>` : '<p class="kbg-caption">No saves with pictures this week.</p>'}
    </section>
    <section class="kbg-section" aria-labelledby="people">
      <h2 class="kbg-heading-20" id="people">People you saved from most</h2>
      <div>${people}</div>
    </section>
    <section class="kbg-section" aria-labelledby="liked">
      <h2 class="kbg-heading-20" id="liked">Liked this week</h2>
      <div class="kbg-stack" data-gap="3">${liked}${trusted}</div>
    </section>
  </main>
  <footer class="kbg-footer">
    <img src="https://design.kasada.dev/brand/kasada-logomark.svg" alt="">
    <span class="kbg-meta">Made on this Mac from Trove · ${esc(day(new Date().toISOString()))}</span>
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
