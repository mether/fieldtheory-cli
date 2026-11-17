// Canonical kinds for registry items, so "badge" finds badge, status-pill and tag across systems.
// kindOf picks among matching kinds by where the word sits in the name; see its comments.

export type KindGroup = 'element' | 'section' | 'effect' | 'chart' | 'app';

interface KindRule {
  kind: string;
  group: KindGroup;
  pattern: RegExp;
}

// Longest alternative first, so "navigation menu" matches whole instead of stopping at "navigation".
const w = (alternatives: string) =>
  new RegExp(`(?:^|\\s)(?:${alternatives.split('|').sort((a, b) => b.length - a.length).join('|')})(?:\\s|$)`);

const RULES: KindRule[] = [
  // Charts first: "bar chart card" is a chart, not a card.
  { kind: 'chart', group: 'chart', pattern: w('charts?|graph|sparkline|heatmap|donut|pie|radar|treemap|funnel|gauge|echarts') },
  // App surfaces and sections
  { kind: 'data-table', group: 'app', pattern: w('data ?table|datatable|data grid|datagrid') },
  { kind: 'dashboard', group: 'app', pattern: w('dashboard|admin') },
  { kind: 'chat', group: 'app', pattern: w('chat|chatbot|message|messages|conversation|thread|prompt ?input|composer|assistant') },
  { kind: 'auth', group: 'section', pattern: w('login|signin|sign in|signup|sign up|auth|register|forgot password') },
  { kind: 'hero', group: 'section', pattern: w('hero') },
  { kind: 'pricing', group: 'section', pattern: w('pricing|plans?|paywall|checkout') },
  { kind: 'features', group: 'section', pattern: w('features?|bento') },
  { kind: 'testimonials', group: 'section', pattern: w('testimonials?|reviews?|quotes?') },
  { kind: 'cta', group: 'section', pattern: w('cta|call to action') },
  { kind: 'faq', group: 'section', pattern: w('faqs?') },
  { kind: 'error-page', group: 'section', pattern: w('not found|404|error page|maintenance') },
  { kind: 'footer', group: 'section', pattern: w('footer') },
  { kind: 'logos', group: 'section', pattern: w('logos?|logo cloud|marquee|integrations?') },
  { kind: 'team', group: 'section', pattern: w('team') },
  { kind: 'stats', group: 'section', pattern: w('stats?|statistics|metrics?|kpi') },
  { kind: 'contact', group: 'section', pattern: w('contact') },
  { kind: 'blog', group: 'section', pattern: w('blog|articles?|posts?') },
  { kind: 'ecommerce', group: 'section', pattern: w('ecommerce|product|products|cart|shop') },
  // Navigation
  { kind: 'sidebar', group: 'element', pattern: w('sidebar|side nav') },
  { kind: 'navbar', group: 'element', pattern: w('navbar|nav|navigation|header|menubar|navigation menu') },
  { kind: 'breadcrumb', group: 'element', pattern: w('breadcrumbs?') },
  { kind: 'pagination', group: 'element', pattern: w('pagination|pager') },
  { kind: 'tabs', group: 'element', pattern: w('tabs?|segmented control') },
  { kind: 'toolbar', group: 'element', pattern: w('toolbar|action bar') },
  { kind: 'command', group: 'element', pattern: w('command|cmdk|command palette|spotlight search') },
  // Overlays
  { kind: 'dialog', group: 'element', pattern: w('dialog|modal|alert dialog|sheet|drawer') },
  { kind: 'popover', group: 'element', pattern: w('popover|hover card|hovercard') },
  { kind: 'tooltip', group: 'element', pattern: w('tooltip') },
  { kind: 'dropdown-menu', group: 'element', pattern: w('dropdown|dropdown menu|context menu|menu') },
  { kind: 'toast', group: 'element', pattern: w('toast|sonner|notification|notifications|snackbar') },
  // Form controls: specific before general
  { kind: 'date-picker', group: 'element', pattern: w('date range picker|date ?picker|date range|calendar|date field|datetime|time picker') },
  { kind: 'file-upload', group: 'element', pattern: w('file upload|upload|dropzone|file input') },
  { kind: 'combobox', group: 'element', pattern: w('combobox|autocomplete|multi ?select') },
  { kind: 'select', group: 'element', pattern: w('select|selector|picker|listbox') },
  { kind: 'checkbox', group: 'element', pattern: w('checkbox|checkboxes') },
  { kind: 'radio', group: 'element', pattern: w('radio|radio group') },
  { kind: 'switch', group: 'element', pattern: w('switch|toggle') },
  { kind: 'slider', group: 'element', pattern: w('slider|range') },
  { kind: 'textarea', group: 'element', pattern: w('textarea|text areas?') },
  { kind: 'form', group: 'element', pattern: w('form|field|fieldset') },
  { kind: 'input', group: 'element', pattern: w('input|input group|text field|search|password|phone|number field|otp|input otp') },
  { kind: 'button', group: 'element', pattern: w('button|btn|icon button|button group') },
  // Display
  { kind: 'badge', group: 'element', pattern: w('badge|badges|pill|chip|tag|tags') },
  { kind: 'avatar', group: 'element', pattern: w('avatar|avatars|avatar group') },
  { kind: 'alert', group: 'element', pattern: w('alert|banner|callout') },
  { kind: 'progress', group: 'element', pattern: w('progress|meter|loader|loading|spinner|skeleton') },
  { kind: 'accordion', group: 'element', pattern: w('accordion|collapsible|disclosure|expandable') },
  { kind: 'carousel', group: 'element', pattern: w('carousel|slideshow|gallery') },
  { kind: 'table', group: 'element', pattern: w('table') },
  { kind: 'timeline', group: 'element', pattern: w('timeline|stepper|steps') },
  { kind: 'empty-state', group: 'element', pattern: w('empty|empty state') },
  { kind: 'kbd', group: 'element', pattern: w('kbd|keyboard|shortcut') },
  { kind: 'list', group: 'element', pattern: w('list|list panel|listview') },
  { kind: 'card', group: 'element', pattern: w('card|cards|tile') },
  // Effects and motion
  { kind: 'text-effect', group: 'effect', pattern: w('text|typewriter|typing|word|words|letters?|heading|title|scramble|shimmer') },
  { kind: 'background', group: 'effect', pattern: w('background|backdrop|aurora|dots|beams?|particles|noise|gradient|waves?|shader') },
  { kind: 'cursor', group: 'effect', pattern: w('cursor|pointer|spotlight|magnet|magnetic') },
  { kind: 'scroll-effect', group: 'effect', pattern: w('scroll|parallax|reveal|sticky') },
];

const NOISE = /^(?:[a-z]|ex|demo|example|base|default|ts|tw|js|css|ui|component|block|pro|v\d+|\d+[a-z]?)$/;

/** Lowercase words from an item name or title: hero267 -> hero, c-input-group-30 -> input group. */
export function words(text: string): string {
  return text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .map((word) => word.replace(/\d+$/, ''))
    .filter((word) => word && !NOISE.test(word))
    .join(' ');
}

export interface KindInput {
  name: string;
  title?: string;
  categories?: string[];
}

/**
 * The canonical kind of a registry item, or undefined when nothing matches. The name decides. The title
 * and categories are read only when the name says nothing ("p-4"), because a title describes what an
 * item contains: "Order receipt with paid badge" is a receipt, not a badge.
 */
export function kindOf(item: KindInput): { kind: string; group: KindGroup } | undefined {
  const name = words(item.name);
  const text = name || words(item.title ?? '') || words((item.categories ?? []).join(' '));
  if (!text) return undefined;
  const hits = RULES.flatMap((rule) => {
    const m = rule.pattern.exec(text);
    if (!m) return [];
    const start = m.index + (m[0].startsWith(' ') ? 1 : 0);
    return [{ rule, start, end: m.index + m[0].trimEnd().length }];
  });
  if (hits.length === 0) return undefined;
  const pick = (list: typeof hits, latest: boolean) =>
    [...list].sort((a, b) => (latest ? b.end - a.end : a.start - b.start) || (b.end - b.start) - (a.end - a.start))[0].rule;
  const first = text.split(' ')[0];
  // Category-first names repeat the category: "stepper stepper badge" is a stepper.
  const categoryFirst = text.split(' ').slice(1).includes(first);
  // A section or chart word wins wherever it sits: "pricing table" is pricing, "chart card" is a chart.
  const strong = hits.filter((h) => h.rule.group === 'section' || h.rule.group === 'chart');
  // Otherwise English puts the head noun last: "tag input" is an input, "status pill" a badge.
  const rule = categoryFirst ? pick(hits, false) : strong.length > 0 ? pick(strong, true) : pick(hits, true);
  return { kind: rule.kind, group: rule.group };
}

export const KINDS = RULES.map((r) => r.kind);
