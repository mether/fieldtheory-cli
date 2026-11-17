// Same rules as research/scripts/inventory.py (2026-11-17), so Trove's counts stay comparable.

const KEEP_FULL = ['vercel.app', 'github.io', 'netlify.app', 'pages.dev', 'framer.website', 'framer.ai', 'framer.app',
  'webflow.io', 'notion.site', 'substack.com', 'medium.com', 'super.site', 'lovable.app', 'replit.app', 'fly.dev', 'workers.dev'];
const TWO_LEVEL = ['co.uk', 'com.au', 'co.jp', 'com.br', 'co.in', 'co.nz'];
const GH_RESERVED = new Set(['orgs', 'settings', 'features', 'topics', 'sponsors', 'marketplace', 'apps', 'collections', 'trending', 'search']);
const X_HOST = /^(www\.|mobile\.)?(x|twitter)\.com$/;

function parse(url: string): URL | undefined {
  try {
    return new URL(url.includes('://') ? url : `https://${url}`);
  } catch {
    return undefined;
  }
}

export function hostOf(url: string): string {
  return (parse(url)?.hostname ?? '').toLowerCase().replace(/^www\./, '');
}

export function pathOf(url: string): string {
  return (parse(url)?.pathname ?? '').toLowerCase();
}

export function isXUrl(url: string): boolean {
  return X_HOST.test(hostOf(url));
}

/** The post id of an X/Twitter status link, else undefined. */
export function tweetIdOf(url: string): string | undefined {
  const u = parse(url);
  if (!u || !X_HOST.test(u.hostname.toLowerCase())) return undefined;
  return /\/status(?:es)?\/(\d+)/.exec(u.pathname)?.[1];
}

export function normUrl(url: string): string {
  const u = parse(url);
  if (!u) return url;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const path = u.pathname.replace(/\/+$/, '');
  const query = u.search.slice(1);
  const keepQuery = query && !host.endsWith('github.com') && !/utm_|ref=|s=\d/.test(query);
  return host + path + (keepQuery ? `?${query}` : '');
}

export function regDomain(host: string): string {
  const parts = host.split('.');
  if (KEEP_FULL.some((suffix) => host.endsWith(suffix))) return host;
  if (TWO_LEVEL.some((suffix) => host.endsWith(suffix))) return parts.slice(-3).join('.');
  return parts.slice(-2).join('.');
}

export function ghRepo(url: string): string | undefined {
  const u = parse(url);
  if (!u || !['github.com', 'www.github.com'].includes(u.hostname.toLowerCase())) return undefined;
  const segments = u.pathname.split('/').filter(Boolean);
  if (segments.length < 2 || GH_RESERVED.has(segments[0])) return undefined;
  return `${segments[0].toLowerCase()}/${segments[1].toLowerCase().replace(/\.git$/, '')}`;
}
