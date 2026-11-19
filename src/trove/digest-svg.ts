import type { SnapSave } from './digest.js';
import type { DigestView } from './digest-view.js';

// Drawn by hand on the brand's published chart classes: the design MCP chart groups columns side by
// side, and the Kasada diagram engine draws cards and arrows, not a map of 100+ posts.

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

const series = (i: number, threads: number) => (i < threads ? `kbg-series-${i + 1}` : 'kbg-series-reference');
/** A post's own words for a label: an article's title, else its text without links. */
export function snippet(s: SnapSave, max = 90): string {
  const t = (s.article?.title ?? s.text).replace(/https?:\/\/\S+|x\.com\/i\/\S+/g, '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t || 'post';
}
const label = (s: SnapSave) => `${s.author ? `@${s.author}: ` : ''}${snippet(s, 120)}`;

function niceMax(n: number): number {
  const step = n <= 10 ? 2 : n <= 25 ? 5 : n <= 50 ? 10 : 20;
  return Math.max(step, Math.ceil(n / step) * step);
}

function dayPlot(v: DigestView, w: number, h: number, size: number): string {
  const left = 36, bottom = h - 22, top = 8;
  const max = niceMax(Math.max(1, ...v.days.map((d) => d.counts.reduce((a, b) => a + b, 0))));
  const y = (n: number) => bottom - ((bottom - top) * n) / max;
  const slot = (w - left) / v.days.length;
  const bar = Math.min(48, slot * 0.6);
  const ticks = [0, max / 2, max].map((t) => `<line x1="${left}" x2="${w}" y1="${y(t)}" y2="${y(t)}" stroke="var(--kbg-border-subtle)" stroke-dasharray="4 4"/>
    <text x="${left - 6}" y="${y(t)}" text-anchor="end" dominant-baseline="middle" font-size="${size}" fill="var(--kbg-text-secondary)">${t}</text>`).join('');
  const cols = v.days.map((d, i) => {
    const x = left + slot * i + (slot - bar) / 2;
    let base = 0;
    const segs = d.counts.map((c, s) => {
      if (c === 0) return '';
      const r = `<rect class="kbg-series-fill ${series(s, v.threads.length)}" x="${x.toFixed(1)}" y="${y(base + c).toFixed(1)}" width="${bar.toFixed(1)}" height="${(y(base) - y(base + c)).toFixed(1)}"/>`;
      base += c;
      return r;
    }).join('');
    const names = [...v.threads.map((t) => t.title), 'Other saves'];
    const tip = `${d.label}: ${base} ${base === 1 ? 'save' : 'saves'}${base ? ` (${d.counts.map((c, s) => (c ? `${names[s]} ${c}` : '')).filter(Boolean).join(', ')})` : ''}`;
    return `${segs}<text x="${(x + bar / 2).toFixed(1)}" y="${h - 4}" text-anchor="middle" font-size="${size}" fill="var(--kbg-text-secondary)">${esc(d.label)}</text>
      <rect class="kbg-hit" x="${(left + slot * i).toFixed(1)}" y="${top}" width="${slot.toFixed(1)}" height="${bottom - top}" fill="transparent" tabindex="0" role="img"><title>${esc(tip)}</title></rect>`;
  }).join('');
  return `<svg width="100%" viewBox="0 0 ${w} ${h}" role="img" aria-label="Saves per day by thread">${ticks}${cols}</svg>`;
}

/** Saves per day, stacked by thread, with "Other saves" for saves in no thread. */
export function dayChart(v: DigestView): string {
  const names = [...v.threads.map((t) => `${t.n} · ${t.title}`), 'Other saves'];
  const rows = v.days.map((d) => `<tr><th scope="row">${esc(d.label)}</th>${d.counts.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('');
  return `<figure class="kbg-chart">
  <figcaption class="kbg-chart-header"><p class="kbg-chart-title">Saves per day, by thread</p>
    <p class="kbg-chart-description">Day the sync first saw each save, in your time zone.</p></figcaption>
  <ul class="kbg-legend">${names.map((n, i) => `<li><span class="kbg-swatch ${series(i, v.threads.length)}"></span>${esc(n)}</li>`).join('')}</ul>
  <div class="kbg-chart-viewport"><div class="kbg-chart-desktop">${dayPlot(v, 640, 240, 12)}</div><div class="kbg-chart-mobile">${dayPlot(v, 360, 220, 11)}</div></div>
  <div class="kbg-visually-hidden"><table><caption>Saves per day, by thread</caption><thead><tr><td></td>${names.map((n) => `<th scope="col">${esc(n)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>
</figure>`;
}

function wrap(text: string, chars: number, lines: number): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if ((line + ' ' + word).trim().length > chars) { out.push(line); line = word; } else line = `${line} ${word}`.trim();
  }
  out.push(line);
  return out.length > lines ? [...out.slice(0, lines - 1), `${out[lines - 1].slice(0, chars - 1)}…`] : out;
}

const PER_ROW = 14, DOT = 16, ROW = 34;

/** A tidy tree: thread, then its sub-themes, then one dot per post. Left to right, never random. */
export function mapSvg(v: DigestView): string {
  const blocks = [
    ...v.threads.map((t, i) => ({ title: `${t.n} · ${t.title}`, cls: series(i, v.threads.length), rows: [...t.groups, ...(t.loose.length ? [{ name: 'More in this thread', saves: t.loose }] : [])] })),
    ...(v.other.length ? [{ title: 'Not in a thread', cls: 'kbg-series-reference', rows: [{ name: 'Other saves', saves: v.other }] }] : []),
  ];
  const W = 1040, tx = 0, tw = 240, gx = 300, dx = 560;
  let y = 8;
  const parts: string[] = [];
  for (const b of blocks) {
    const heights = b.rows.map((r) => Math.max(ROW, Math.ceil(r.saves.length / PER_ROW) * DOT + 18));
    const total = heights.reduce((a, c) => a + c, 0);
    const lines = wrap(b.title, 30, 3);
    const nodeH = Math.max(40, lines.length * 18 + 16);
    const ny = y + Math.max(0, (total - nodeH) / 2);
    parts.push(`<rect x="${tx}" y="${ny}" width="${tw}" height="${nodeH}" rx="6" fill="var(--kbg-surface-primary)" stroke="var(--kbg-border-default)"/>
      <circle class="kbg-series-fill ${b.cls}" cx="${tx + 18}" cy="${ny + 20}" r="5"/>
      <text x="${tx + 32}" y="${ny + 24}" font-size="13" font-weight="500" fill="var(--kbg-text-primary)">${lines.map((l, i) => `<tspan x="${tx + 32}" dy="${i ? 18 : 0}">${esc(l)}</tspan>`).join('')}<title>${esc(b.title)}</title></text>`);
    let ry = y;
    b.rows.forEach((r, i) => {
      const cy = ry + 17;
      parts.push(`<path d="M${tx + tw},${ny + nodeH / 2} C${tx + tw + 30},${ny + nodeH / 2} ${gx - 30},${cy} ${gx - 8},${cy}" fill="none" stroke="var(--kbg-border-default)"/>
        <text x="${gx}" y="${cy}" dominant-baseline="middle" font-size="13" fill="var(--kbg-text-primary)">${esc(wrap(r.name, 34, 1)[0])} <tspan fill="var(--kbg-text-secondary)">${r.saves.length}</tspan><title>${esc(r.name)}</title></text>
        <line x1="${dx - 24}" x2="${dx - 10}" y1="${cy}" y2="${cy}" stroke="var(--kbg-border-default)"/>`);
      r.saves.forEach((s, k) => {
        const x = dx + (k % PER_ROW) * DOT, yy = cy + Math.floor(k / PER_ROW) * DOT;
        parts.push(`<a href="${esc(s.link)}" target="_blank" rel="noopener"><circle class="kbg-series-fill ${b.cls}" cx="${x}" cy="${yy}" r="5.5"/><title>${esc(label(s))}</title></a>`);
      });
      ry += heights[i];
    });
    y += total + 20;
  }
  return `<svg class="kbg-custom-map" width="100%" viewBox="0 0 ${W} ${y}" role="img" aria-label="Map of this week's saves: threads, their sub-themes, and one dot per post">${parts.join('')}</svg>`;
}

/** The same map as nested lists: the narrow layout, and the keyboard and screen-reader view. */
export function mapList(v: DigestView): string {
  const item = (s: SnapSave) => `<li><a class="kbg-link" href="${esc(s.link)}" target="_blank" rel="noopener">${esc(label(s))}</a></li>`;
  const block = (title: string, rows: Array<{ name: string; saves: SnapSave[] }>) => `<li><details><summary>${esc(title)} · ${rows.reduce((n, r) => n + r.saves.length, 0)}</summary><ul>${rows.map((r) =>
    `<li>${esc(r.name)} · ${r.saves.length}<ul>${r.saves.map(item).join('')}</ul></li>`).join('')}</ul></details></li>`;
  return `<ul class="kbg-custom-maplist">${v.threads.map((t) => block(`${t.n} · ${t.title}`, [...t.groups, ...(t.loose.length ? [{ name: 'More in this thread', saves: t.loose }] : [])])).join('')}${
    v.other.length ? block('Not in a thread', [{ name: 'Other saves', saves: v.other }]) : ''}</ul>`;
}
