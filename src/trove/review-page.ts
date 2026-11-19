// The review page: one HTML document on the Kasada brand stylesheet, with its script inline.
// Cards come from /api/cards; each mark button posts to /api/mark and shows the stored state.
// Suggested is the first view: model suggestions from /api/suggestions, each confirmed or rejected by Mack.

export function reviewPage(token: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Review saves · Trove</title>
<link rel="stylesheet" href="https://design.kasada.dev/kasada-brand.css">
<style>
  .kbg-custom-controls { display: flex; flex-wrap: wrap; gap: var(--kbg-space-4) var(--kbg-space-8); align-items: end; }
  .kbg-custom-control { display: grid; gap: var(--kbg-space-2); }
  .kbg-custom-toggles { display: flex; flex-wrap: wrap; gap: var(--kbg-space-2); }
  .kbg-custom-cards { list-style: none; margin: 0; padding: 0; display: grid; gap: var(--kbg-space-6);
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 300px), 1fr)); }
  .kbg-custom-card { display: grid; grid-template-rows: auto 1fr auto; gap: var(--kbg-space-3);
    border: 1px solid var(--kbg-border-subtle); border-radius: var(--kbg-radius); padding: var(--kbg-space-3);
    background: var(--kbg-surface-primary); outline-offset: 2px; }
  .kbg-custom-card:focus-within, .kbg-custom-card:focus { border-color: var(--kbg-border-strong); }
  .kbg-custom-card:focus-visible { outline: 2px solid var(--kbg-focus); }
  .kbg-custom-media { display: grid; gap: var(--kbg-space-1); grid-template-columns: repeat(var(--n, 1), 1fr);
    border-radius: var(--kbg-radius-small); overflow: hidden; background: var(--kbg-surface-secondary); }
  .kbg-custom-media img, .kbg-custom-media video { display: block; width: 100%; height: 220px; object-fit: cover; }
  .kbg-custom-media[data-count="1"] img, .kbg-custom-media[data-count="1"] video { height: auto; max-height: 360px; object-fit: contain; }
  .kbg-custom-text { display: grid; gap: var(--kbg-space-1); align-content: start; overflow-wrap: anywhere; }
  .kbg-custom-text p { margin: 0; display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; }
  .kbg-custom-marks { display: flex; flex-wrap: wrap; gap: var(--kbg-space-2); }
  .kbg-custom-more { display: flex; justify-content: center; padding-block: var(--kbg-space-8); }
  .kbg-custom-count { color: var(--kbg-text-secondary); }
  [aria-pressed="true"] > .kbg-custom-count { color: inherit; }
  .kbg-custom-posts { list-style: none; margin: 0; padding: 0; display: grid; gap: var(--kbg-space-3); }
  .kbg-custom-posts li { display: grid; gap: var(--kbg-space-1); border-top: 1px solid var(--kbg-border-subtle); padding-top: var(--kbg-space-2); }
  .kbg-custom-posts a { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .kbg-custom-card[data-person] { align-self: start; }
  .kbg-custom-replaced { display: grid; gap: var(--kbg-space-1); border-top: 1px solid var(--kbg-border-subtle); padding-top: var(--kbg-space-2); }
  .kbg-custom-replaced a { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .kbg-custom-card[data-decided] { opacity: 0.6; }
  .kbg-custom-card[data-suggestion]:not(:has(.kbg-custom-media)) { grid-template-rows: 1fr auto; }
  .kbg-custom-keys kbd { font-family: inherit; border: 1px solid var(--kbg-border-default); border-radius: var(--kbg-radius-small); padding: 0 var(--kbg-space-1); }
</style>
</head>
<body class="kbg-report" data-theme="light">
<a class="kbg-skip-link" href="#cards">Skip to the cards</a>
<div class="kbg-shell">
  <header class="kbg-header">
    <div class="kbg-identity"><img src="https://design.kasada.dev/brand/kasada-logo.svg" alt="Kasada"></div>
  </header>
  <main>
    <section class="kbg-section">
      <div class="kbg-stack" data-gap="6">
        <div class="kbg-stack" data-gap="2">
          <h1 class="kbg-title">Review your saves</h1>
          <p class="kbg-lede">Marks and suggestions only record your view. They never hide a save.</p>
        </div>
        <div class="kbg-custom-controls" role="group" aria-label="Filters">
          <div class="kbg-custom-control"><span class="kbg-label" id="l-type">Kind</span>
            <div class="kbg-custom-toggles" data-param="type" aria-labelledby="l-type">
              <button class="kbg-button" data-variant="tertiary" data-value="suggested" aria-pressed="true">Suggested</button>
              <button class="kbg-button" data-variant="tertiary" data-value="save" aria-pressed="false">Saves</button>
              <button class="kbg-button" data-variant="tertiary" data-value="system" aria-pressed="false">Design systems</button>
              <button class="kbg-button" data-variant="tertiary" data-value="person" aria-pressed="false">People</button>
            </div></div>
          <div class="kbg-custom-control" data-for="suggested"><span class="kbg-label" id="l-skind">Suggestion</span>
            <div class="kbg-custom-toggles" data-param="skind" aria-labelledby="l-skind">
              <button class="kbg-button" data-variant="tertiary" data-value="" aria-pressed="true">All <span class="kbg-numeric kbg-custom-count" id="n-s-all"></span></button>
              <button class="kbg-button" data-variant="tertiary" data-value="stale" aria-pressed="false">Stale <span class="kbg-numeric kbg-custom-count" id="n-s-stale"></span></button>
              <button class="kbg-button" data-variant="tertiary" data-value="slop" aria-pressed="false">Slop <span class="kbg-numeric kbg-custom-count" id="n-s-slop"></span></button>
              <button class="kbg-button" data-variant="tertiary" data-value="answered" aria-pressed="false">Answered <span class="kbg-numeric kbg-custom-count" id="n-s-answered"></span></button>
            </div></div>
          <div class="kbg-custom-control" data-for="cards"><span class="kbg-label" id="l-show">Show</span>
            <div class="kbg-custom-toggles" data-param="show" aria-labelledby="l-show">
              <button class="kbg-button" data-variant="tertiary" data-value="unreviewed" aria-pressed="true">Not reviewed <span class="kbg-numeric kbg-custom-count" id="n-unreviewed"></span></button>
              <button class="kbg-button" data-variant="tertiary" data-value="liked" aria-pressed="false">Liked <span class="kbg-numeric kbg-custom-count" id="n-liked"></span></button>
              <button class="kbg-button" data-variant="tertiary" data-value="stale" aria-pressed="false">Stale <span class="kbg-numeric kbg-custom-count" id="n-stale"></span></button>
              <button class="kbg-button" data-variant="tertiary" data-value="sloppy" aria-pressed="false">Sloppy but useful <span class="kbg-numeric kbg-custom-count" id="n-sloppy"></span></button>
              <button class="kbg-button" data-variant="tertiary" data-value="all" aria-pressed="false">All <span class="kbg-numeric kbg-custom-count" id="n-all"></span></button>
            </div></div>
          <div class="kbg-custom-control" data-for="cards"><span class="kbg-label" id="l-order">Order</span>
            <div class="kbg-custom-toggles" data-param="order" aria-labelledby="l-order">
              <button class="kbg-button" data-variant="tertiary" data-value="newest" aria-pressed="true">Newest first</button>
              <button class="kbg-button" data-variant="tertiary" data-value="oldest" aria-pressed="false">Oldest first</button>
            </div></div>
          <div class="kbg-custom-control"><span class="kbg-label" id="l-theme">Theme</span>
            <div class="kbg-custom-toggles" id="theme" aria-labelledby="l-theme">
              <button class="kbg-button" data-variant="tertiary" data-value="light" aria-pressed="true">Light</button>
              <button class="kbg-button" data-variant="tertiary" data-value="dark" aria-pressed="false">Dark</button>
            </div></div>
        </div>
        <p class="kbg-caption kbg-custom-keys">Keys: <kbd>J</kbd> next, <kbd>K</kbd> back, <span data-for="suggested"><kbd>Y</kbd> yes, <kbd>N</kbd> no, keep it, </span><span data-for="cards"><kbd>L</kbd> like, <kbd>S</kbd> stale, <kbd>U</kbd> sloppy but useful, </span><kbd>O</kbd> open.</p>
      </div>
    </section>
    <section class="kbg-section" aria-labelledby="cards-heading">
      <h2 class="kbg-heading-20" id="cards-heading"><span id="heading-text">Loading</span></h2>
      <p class="kbg-state" data-status="error" id="error" hidden></p>
      <div><ul class="kbg-custom-cards" id="cards"></ul></div>
      <p class="kbg-caption" id="empty" hidden>Nothing here. Pick another filter.</p>
      <div class="kbg-custom-more"><button class="kbg-button" id="more" hidden>Show more</button></div>
    </section>
  </main>
  <footer class="kbg-footer">
    <img src="https://design.kasada.dev/brand/kasada-logomark.svg" alt="">
    <span class="kbg-meta">Trove review · marks are saved on this Mac only</span>
  </footer>
</div>
<script>
const TOKEN = ${JSON.stringify(token)};
const state = { type: 'suggested', skind: '', cursor: '', show: 'unreviewed', order: 'newest', offset: 0, total: 0 };
const LABEL = { like: 'Like', stale: 'Stale', sloppy: 'Sloppy but useful' };
const HEADING = { unreviewed: 'Not reviewed', liked: 'Liked', stale: 'Stale', sloppy: 'Sloppy but useful', all: 'All' };
const $ = (id) => document.getElementById(id);
const api = (p, init = {}) => fetch(p, { ...init, headers: { 'x-trove-token': TOKEN, 'content-type': 'application/json' } })
  .then(async (r) => { const b = await r.json(); if (!r.ok) throw new Error(b.error || r.statusText); return b; });

function el(tag, attrs = {}, kids = []) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) k === 'text' ? (n.textContent = v) : n.setAttribute(k, v);
  for (const k of kids) n.append(k);
  return n;
}

function card(c) {
  const kind = c.type === 'save' ? 'save' : 'system';
  const media = el('div', { class: 'kbg-custom-media', 'data-count': String(c.media.length), style: '--n:' + Math.min(c.media.length, 2) });
  for (const m of c.media) {
    const src = '/media/' + kind + '/' + encodeURIComponent(m.file) + '?t=' + TOKEN;
    media.append(m.video ? el('video', { src, ...(m.poster ? { poster: '/media/' + kind + '/' + encodeURIComponent(m.poster) + '?t=' + TOKEN } : {}), muted: '', loop: '', playsinline: '', preload: 'none', controls: '', 'aria-label': 'Video from the save' })
      : el('img', { src, alt: c.type === 'save' ? 'Image from the save' : 'Home page of ' + c.title, loading: 'lazy' }));
  }
  const date = c.date ? new Date(c.date).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  const who = c.author ? '@' + c.author : c.text;
  const text = el('div', { class: 'kbg-custom-text' }, [
    el('a', { class: 'kbg-link', href: c.link, target: '_blank', rel: 'noopener', text: c.type === 'save' ? who : c.title }),
    el('span', { class: 'kbg-meta', text: [c.type === 'save' || c.text === c.title ? '' : c.text, date].filter(Boolean).join(' · ') }),
    ...(c.type === 'save' ? [el('p', { class: 'kbg-caption', text: c.text })] : []),
  ]);
  const marks = el('div', { class: 'kbg-custom-marks', role: 'group', 'aria-label': 'Marks' });
  for (const m of ['like', 'stale', 'sloppy']) {
    const b = el('button', { class: 'kbg-button', 'data-mark': m, 'aria-pressed': String(c.marks[m]), text: LABEL[m] });
    b.addEventListener('click', () => toggle(li, c, m, b));
    marks.append(b);
  }
  const li = el('li', { class: 'kbg-custom-card', tabindex: '0', 'aria-label': (c.author ? '@' + c.author + ': ' : '') + c.title }, [media, text, marks]);
  li.dataset.link = c.link;
  return li;
}

async function toggle(li, c, mark, button) {
  const on = button.getAttribute('aria-pressed') !== 'true';
  button.disabled = true;
  try {
    const s = await api('/api/mark', { method: 'POST', body: JSON.stringify({ kind: c.target.kind, key: c.target.key, mark, on }) });
    c.marks = s;
    for (const b of li.querySelectorAll('[data-mark]')) b.setAttribute('aria-pressed', String(s[b.dataset.mark]));
    $('error').hidden = true;
    refreshCounts();
  } catch (e) {
    $('error').textContent = 'The mark was not saved: ' + e.message;
    $('error').hidden = false;
  } finally {
    button.disabled = false;
  }
}

function personCard(p) {
  const media = el('div', { class: 'kbg-custom-media', 'data-count': String(Math.max(p.media.length, 1)), style: '--n:' + Math.max(1, Math.min(p.media.length, 3)) });
  for (const m of p.media) {
    const file = m.video && m.poster ? m.poster : m.file;
    if (/\\.(mp4|mov|webm)$/i.test(file)) continue;
    media.append(el('img', { src: '/media/save/' + encodeURIComponent(file) + '?t=' + TOKEN, alt: 'From a save by @' + p.handle, loading: 'lazy' }));
  }
  const last = p.lastSaved ? new Date(p.lastSaved).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  const posts = el('ul', { class: 'kbg-custom-posts', hidden: '' });
  const text = el('div', { class: 'kbg-custom-text' }, [
    el('a', { class: 'kbg-link', href: 'https://x.com/' + p.handle, target: '_blank', rel: 'noopener', text: '@' + p.handle }),
    el('span', { class: 'kbg-meta', text: p.saves + ' saves · ' + p.liked + ' liked' + (last ? ' · newest ' + last : '') }),
  ]);
  const trust = el('button', { class: 'kbg-button', 'aria-pressed': String(p.trusted), text: 'Trusted source' });
  trust.addEventListener('click', async () => {
    trust.disabled = true;
    try {
      const s = await api('/api/mark', { method: 'POST', body: JSON.stringify({ kind: 'resource', key: p.handle, mark: 'trusted', on: trust.getAttribute('aria-pressed') !== 'true' }) });
      trust.setAttribute('aria-pressed', String(s.trusted));
      $('error').hidden = true;
    } catch (e) { $('error').textContent = 'The mark was not saved: ' + e.message; $('error').hidden = false; }
    finally { trust.disabled = false; }
  });
  const recent = el('button', { class: 'kbg-button', 'data-variant': 'tertiary', text: 'Recent posts' });
  recent.addEventListener('click', async () => {
    if (!posts.hidden) { posts.hidden = true; recent.textContent = 'Recent posts'; return; }
    recent.disabled = true; recent.textContent = 'Reading X';
    try {
      const r = await api('/api/people/recent?handle=' + encodeURIComponent(p.handle));
      posts.replaceChildren(...(r.posts.length ? r.posts.slice(0, 5).map((x) => el('li', {}, [
        el('a', { class: 'kbg-link', href: x.url, target: '_blank', rel: 'noopener', text: x.text.slice(0, 140) || 'Post' }),
        el('span', { class: 'kbg-meta', text: [x.date && new Date(x.date).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }), x.likes.toLocaleString() + ' likes'].filter(Boolean).join(' · ') }),
      ])) : [el('li', { class: 'kbg-meta', text: 'No posts in the last 30 days.' })]));
      posts.hidden = false; recent.textContent = 'Hide posts';
      $('error').hidden = true;
    } catch (e) { recent.textContent = 'Recent posts'; $('error').textContent = 'Could not read X: ' + e.message; $('error').hidden = false; }
    finally { recent.disabled = false; }
  });
  const li = el('li', { class: 'kbg-custom-card', tabindex: '0', 'aria-label': '@' + p.handle }, [media, text, el('div', { class: 'kbg-custom-marks' }, [trust, recent]), posts]);
  li.dataset.person = p.handle;
  li.dataset.link = 'https://x.com/' + p.handle;
  return li;
}

const KIND = { stale: 'stale', slop: 'slop' };
function suggestionCard(c) {
  const media = el('div', { class: 'kbg-custom-media', 'data-count': String(c.media.length), style: '--n:' + Math.min(c.media.length, 2) });
  for (const m of c.media.slice(0, 2)) {
    const file = m.video && m.poster ? m.poster : m.file;
    if (/\\.(mp4|mov|webm)$/i.test(file)) continue;
    media.append(el('img', { src: '/media/save/' + encodeURIComponent(file) + '?t=' + TOKEN, alt: 'Image from the save', loading: 'lazy' }));
  }
  const date = (d) => d ? new Date(d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  const kids = [
    el('span', { class: 'kbg-label', text: 'Suggested: ' + KIND[c.kind] }),
    el('a', { class: 'kbg-link', href: c.link, target: '_blank', rel: 'noopener', text: c.author ? '@' + c.author : 'Post' }),
    el('span', { class: 'kbg-meta', text: date(c.date) }),
    el('p', { class: 'kbg-caption', text: c.text || '(no text)' }),
    el('p', { class: 'kbg-caption' }, [el('strong', { text: 'Why: ' }), c.reason]),
  ];
  if (c.replacedBy) kids.push(el('div', { class: 'kbg-custom-replaced' }, [
    el('span', { class: 'kbg-meta', text: 'Replaced by' + (c.replacedBy.author ? ' @' + c.replacedBy.author : '') + (c.replacedBy.date ? ' · ' + date(c.replacedBy.date) : '') }),
    el('a', { class: 'kbg-link kbg-caption', href: c.replacedBy.link, target: '_blank', rel: 'noopener', text: c.replacedBy.text || 'Newer post' }),
  ]));
  const text = el('div', { class: 'kbg-custom-text' }, kids);
  const actions = el('div', { class: 'kbg-custom-marks', role: 'group', 'aria-label': 'Decision' });
  const li = el('li', { class: 'kbg-custom-card', tabindex: '0', 'aria-label': 'Suggested ' + KIND[c.kind] + ': ' + (c.author ? '@' + c.author + ': ' : '') + c.text.slice(0, 80) }, [...(c.media.length ? [media] : []), text, actions]);
  li.dataset.link = c.link;
  li.dataset.suggestion = c.kind;
  showActions(li, c, actions);
  return li;
}

function showActions(li, c, actions) {
  if (c.status !== 'open') {
    const change = el('button', { class: 'kbg-button', 'data-variant': 'tertiary', text: 'Change' });
    change.addEventListener('click', () => { c.status = 'open'; showActions(li, c, actions); actions.querySelector('button')?.focus(); });
    actions.replaceChildren(el('span', { class: 'kbg-meta', role: 'status', text: c.status === 'confirmed' ? 'Marked ' + KIND[c.kind] : 'Kept: not suggested again' }), change);
    li.dataset.decided = '';
    return;
  }
  delete li.dataset.decided;
  const yes = el('button', { class: 'kbg-button', 'data-decision': 'confirm', text: 'Yes, ' + KIND[c.kind] });
  const no = el('button', { class: 'kbg-button', 'data-variant': 'secondary', 'data-decision': 'reject', text: 'No, keep it' });
  for (const b of [yes, no]) b.addEventListener('click', () => decide(li, c, b.dataset.decision, actions));
  actions.replaceChildren(yes, no);
}

async function decide(li, c, decision, actions) {
  for (const b of actions.querySelectorAll('button')) b.disabled = true;
  try {
    const r = await api('/api/suggestion', { method: 'POST', body: JSON.stringify({ key: c.key, kind: c.kind, decision }) });
    c.status = r.status;
    showActions(li, c, actions);
    $('error').hidden = true;
  } catch (e) {
    for (const b of actions.querySelectorAll('button')) b.disabled = false;
    $('error').textContent = 'Your answer was not saved: ' + e.message;
    $('error').hidden = false;
  }
}

async function fetchSuggestions(reset) {
  if (reset) { state.offset = 0; state.cursor = ''; $('cards').replaceChildren(); $('heading-text').textContent = 'Loading'; }
  $('more').hidden = true;
  try {
    const answered = state.skind === 'answered';
    const r = await api('/api/suggestions?status=' + (answered ? 'answered' : 'open') + '&kind=' + (answered ? '' : state.skind) + '&after=' + encodeURIComponent(state.cursor) + '&limit=40');
    $('n-s-all').textContent = (r.counts.stale + r.counts.slop).toLocaleString();
    $('n-s-stale').textContent = r.counts.stale.toLocaleString();
    $('n-s-slop').textContent = r.counts.slop.toLocaleString();
    $('n-s-answered').textContent = r.counts.answered.toLocaleString();
    for (const c of r.cards) $('cards').append(suggestionCard(c));
    state.offset += r.cards.length;
    if (r.cards.length) state.cursor = r.cards[r.cards.length - 1].cursor;
    $('heading-text').textContent = answered ? 'Answered · ' + r.total.toLocaleString() : 'Suggested · ' + r.total.toLocaleString() + ' to answer';
    $('empty').textContent = answered ? 'Nothing answered yet.' : 'No open suggestions. Run ft trove suggest to make more.';
    $('empty').hidden = r.total > 0;
    $('more').hidden = state.offset >= r.total;
    $('error').hidden = true;
  } catch (e) {
    $('heading-text').textContent = 'Could not load';
    $('error').textContent = 'Trove did not answer: ' + e.message + '. Run ft trove review again.';
    $('error').hidden = false;
  }
}

function query(offset, limit) {
  return '/api/cards?type=' + state.type + '&show=' + state.show + '&order=' + state.order + '&offset=' + offset + '&limit=' + limit;
}

function showCounts(r) {
  for (const k of ['unreviewed', 'liked', 'stale', 'sloppy', 'all']) $('n-' + k).textContent = r.counts[k].toLocaleString();
}

async function refreshCounts() {
  try { showCounts(await api(query(0, 1))); } catch {}
}

let loading = null;
function load(reset) {
  if (loading && !reset) return loading;
  loading = fetchCards(reset).finally(() => { loading = null; });
  return loading;
}

async function fetchCards(reset) {
  const view = state.type === 'person' || state.type === 'suggested' ? state.type : 'cards';
  for (const c of document.querySelectorAll('[data-for]')) c.hidden = c.dataset.for !== view;
  $('empty').textContent = 'Nothing here. Pick another filter.';
  if (state.type === 'person') return fetchPeople(reset);
  if (state.type === 'suggested') return fetchSuggestions(reset);
  if (reset) { state.offset = 0; $('cards').replaceChildren(); $('heading-text').textContent = 'Loading'; }
  $('more').hidden = true;
  try {
    const r = await api(query(state.offset, 40));
    state.total = r.total;
    showCounts(r);
    for (const c of r.cards) $('cards').append(card(c));
    state.offset += r.cards.length;
    $('heading-text').textContent = HEADING[state.show] + ' · ' + r.total.toLocaleString() + ' ' + (state.type === 'save' ? (r.total === 1 ? 'save' : 'saves') : (r.total === 1 ? 'design system' : 'design systems'));
    $('empty').hidden = r.total > 0;
    $('more').hidden = state.offset >= r.total;
    $('error').hidden = true;
  } catch (e) {
    $('heading-text').textContent = 'Could not load';
    $('error').textContent = 'Trove did not answer: ' + e.message + '. Run ft trove review again.';
    $('error').hidden = false;
  }
}

async function fetchPeople(reset) {
  if (reset) { state.offset = 0; $('cards').replaceChildren(); $('heading-text').textContent = 'Loading'; }
  $('more').hidden = true;
  try {
    const r = await api('/api/people?offset=' + state.offset + '&limit=40');
    for (const p of r.people) $('cards').append(personCard(p));
    state.offset += r.people.length;
    $('heading-text').textContent = 'People · ' + r.total.toLocaleString() + ' with 3 or more saves · ' + r.trusted + ' trusted';
    $('empty').hidden = r.total > 0;
    $('more').hidden = state.offset >= r.total;
    $('error').hidden = true;
  } catch (e) {
    $('heading-text').textContent = 'Could not load';
    $('error').textContent = 'Trove did not answer: ' + e.message + '. Run ft trove review again.';
    $('error').hidden = false;
  }
}

for (const group of document.querySelectorAll('[data-param]')) {
  group.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    for (const x of group.querySelectorAll('button')) x.setAttribute('aria-pressed', String(x === b));
    state[group.dataset.param] = b.dataset.value;
    load(true);
  });
}
$('more').addEventListener('click', () => load(false));

function setTheme(t) {
  document.body.dataset.theme = t;
  for (const b of $('theme').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.value === t));
  try { localStorage.setItem('trove-review-theme', t); } catch {}
}
$('theme').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setTheme(b.dataset.value); });
try { setTheme(localStorage.getItem('trove-review-theme') === 'dark' ? 'dark' : 'light'); } catch {}

document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || /input|textarea/i.test(e.target.tagName)) return;
  const cards = [...document.querySelectorAll('.kbg-custom-card')];
  const at = cards.indexOf(document.activeElement.closest?.('.kbg-custom-card'));
  const key = e.key.toLowerCase();
  if (key === 'j' || key === 'k') {
    const next = cards[Math.max(0, Math.min(cards.length - 1, at + (key === 'j' ? 1 : -1)))];
    next?.focus();
    next?.scrollIntoView({ block: 'nearest' });
    if (key === 'j' && at >= cards.length - 3 && !$('more').hidden) load(false);
    e.preventDefault();
    return;
  }
  if (state.type === 'suggested') {
    const decision = { y: 'confirm', n: 'reject' }[key];
    const b = at >= 0 && decision && cards[at].querySelector('[data-decision="' + decision + '"]');
    if (b && !b.disabled) { b.click(); e.preventDefault(); const next = cards[at + 1]; next?.focus(); next?.scrollIntoView({ block: 'nearest' }); }
    if (key === 'o' && at >= 0) window.open(cards[at].dataset.link, '_blank', 'noopener');
    return;
  }
  const mark = { l: 'like', s: 'stale', u: 'sloppy' }[key];
  if (at < 0 || (mark && state.type === 'person')) return;
  if (mark) { cards[at].querySelector('[data-mark="' + mark + '"]').click(); e.preventDefault(); }
  if (key === 'o') window.open(cards[at].dataset.link, '_blank', 'noopener');
});

api('/api/suggestions?limit=1').then((r) => {
  if (r.counts.stale + r.counts.slop === 0) document.querySelector('[data-param=type] [data-value=save]').click();
  else load(true);
}, () => load(true));
</script>
</body>
</html>`;
}
