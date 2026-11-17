import { ghRepo, hostOf, isXUrl, pathOf, regDomain } from './url.js';

// Ported from research/scripts/inventory.py ds_entities (2026-11-17). The deny list holds
// entities read by hand and judged not to be a design system or component library.

const DS_SEED = /(^|[./-])(shadcn|magicui|magic-ui|aceternity|originui|coss|kokonutui|animate-ui|reui|tailark|21st|motion-primitives|cult-ui|skiper-ui|uiverse|reactbits|react-bits|intentui|heroui|radix-ui|base-ui|ark-ui|park-ui|mantine|chakra-ui|tremor|untitledui|tailwindui|efferd|launchui|shadcnblocks|preline|daisyui|flyonui|hyperui|uiarc|originkit|canvasui|iconiqui|boardui|rareui|eldoraui|hextaui|kibo-ui|diceui|nyxbui|spectrumui|fancycomponents|smoothui|react-aria|ariakit|headlessui|tamagui|gluestack|uilayouts|ui-layouts|cuicui|tweakcn|basecn|8starlabs|systaliko|beui|shadcn-ui|shadcnui|shadcn\.io|tailwindplus)([./-]|$)/i;
const COLL_HOST = /are\.na|cosmos\.so|savee\.(it|com)|mobbin|godly\.website|land-book|siteinspire|lapa\.ninja|minimal\.gallery|onepagelove|awwwards|refero|curated\.design|collectui|bestdesignsonx|recent\.design|inspora|cuedesign|darkmodedesign|httpster|saaslandingpage|landingfolio|designvault|footer\.design|navbar\.gallery|checklist\.design|inspired-ui|codemyui|illustrationui/;
const HAND_DS = new Set(['transitions.dev', 'bencho.dev', 'aicss.dev', 'libraries.dev', 'kobra.systems', 'evilcharts.com', 'amicro.vercel.app', 'scrolltide.co', 'designsystemchecklist.com']);
const DS_TEXT = /design system|component librar|ui kit|ui library|shadcn|registry|copy[- ]paste components|components? (?:collection|kit)|tailwind components|react components|blocks? library/i;
const DS_HOST = /(^ui\.|ui\.(com|dev|io|sh|app|so|design|co|pro|xyz|tech|me)$|^components?\.|registry|shadcn|kit\.|uikit|-ui\.|^blocks\.)/;
const DS_REPO = /(^|[-_/.])(ui|components?|registry|design-?system|ui-?kit|blocks|primitives)([-_.]|$)/;
const DS_DENY = new Set(['mattrothenberg.com', 'artblocks.io', 'conductor.build', 'craftwork.design', 'developerway.com', 'eververse.ai',
  'gabe.pizza', 'hueapp.io', 'impeccable.style', 'liveblocks.io', 'llamasheets.vercel.app', 'localhost', 'lukew.com',
  'medium.com', 'michaellivs.com', 'r2.dev', 'skills.sh', 'squints.app', 'syntax.fm', 'ui-skills.com', 'wisprflow.ai',
  'ui.social', 'ibelick/ui-skills', 'rjmahesh/ui-redline-walkthrough', 'nextlevelbuilder/ui-ux-pro-max-skill',
  'cerealbox39/ui-editor', 'jason-uxui/gray-ui-csm', 'crm-customer-ui.vercel.app', 'kasada/design-registry',
  'namethatui.com', 'zoom-chart-demo.vercel.app', 'landing.love', 'learn-ui.com', 'interfaces.dev', 'interfacecraft.dev',
  'neuform.ai', 'aianddesign.systems', 'codedvisuals.com', 'lab.anishfn.ink', 'lab.xevrion.dev', 'devl.dev',
  'designeer.xyz', 'dejiajetomobi.com', 'anmol16.workers.dev', 'sanchomuzax/hermes-webui', 'carmahhawwari/ui-design-brain',
  // Checked by hand on 2026-11-17: an Open Graph image tool and an app builder.
  'ogkit.dev', 'v0.app',
  // Found in Apple Notes on 2026-11-17: Ubiquiti's site and a code-splitting library.
  'ui.com', 'gregberge/loadable-components']);
/** A denied domain also denies its subdomains. */
const denied = (host: string) => DS_DENY.has(host) || [...DS_DENY].some((d) => host.endsWith(`.${d}`));
const NOT_DS_HOST = new Set(['github.com', 'vercel.app', 'x.com', 'youtube.com', 'figma.com', 'npmjs.com', 'gist.github.com']);

export type DesignSystemKind = 'shadcn-registry' | 'design-system' | 'ui-kit' | 'component-library';

export interface DesignSystemHit {
  entity: string;
  kind: DesignSystemKind;
  evidence: string;
  url: string;
}

function evidenceFor(url: string, host: string, path: string, repo: string | undefined, textual: boolean, linkCount: number): string | undefined {
  const blob = host + path;
  if (HAND_DS.has(host)) return 'hand-reviewed';
  // "registry" in an article path (Dependabot's private registry, blog posts) is not a component registry.
  if (host.includes('registry') || path.endsWith('registry.json') || /\/r\/[\w-]+\.json/.test(path)) return 'url:registry';
  if (repo && DS_REPO.test(repo.split('/')[1])) return 'repo-name';
  if (!repo && !NOT_DS_HOST.has(host) && DS_HOST.test(host)) return 'host-pattern';
  if (DS_SEED.test(host) || (repo && DS_SEED.test(repo))) return 'seed-list';
  if (textual && linkCount <= 2 && !NOT_DS_HOST.has(host) && !repo) return 'text-context';
  return undefined;
}

function kindFor(textLower: string, blob: string): DesignSystemKind {
  if (textLower.includes('shadcn') || blob.includes('registry') || blob.includes('shadcn')) return 'shadcn-registry';
  if (textLower.includes('design system') || blob.includes('design-system')) return 'design-system';
  if (textLower.includes('ui kit') || blob.includes('uikit') || blob.includes('ui-kit')) return 'ui-kit';
  return 'component-library';
}

/**
 * The site a design system lives on. Usually the registrable domain, so www and page paths merge.
 * When the subdomain itself names the system (ui.elevenlabs.io, atlaskit.atlassian.com), the
 * subdomain is the system and the parent domain is only the company.
 */
export function siteEntity(host: string): string {
  const domain = regDomain(host);
  const sub = host.endsWith(`.${domain}`) ? host.slice(0, -(domain.length + 1)) : '';
  if (!sub) return domain;
  const label = `${sub}.`;
  return DS_HOST.test(label) || /kit\./.test(label) || DS_SEED.test(sub) ? host : domain;
}

/** Design-system entities among a save's outbound links. Entity = GitHub owner/repo, else registrable domain. */
export function designSystemHits(outboundLinks: string[], text: string): DesignSystemHit[] {
  const textual = DS_TEXT.test(text);
  const textLower = text.toLowerCase();
  const hits = new Map<string, DesignSystemHit>();
  for (const url of outboundLinks) {
    const host = hostOf(url);
    const path = pathOf(url);
    const repo = ghRepo(url);
    const entity = repo ?? siteEntity(host);
    // An X post is a save, never a design system, even when a note mentions one beside it.
    if (isXUrl(url) || DS_DENY.has(entity) || DS_DENY.has(regDomain(host)) || denied(host) || COLL_HOST.test(host)) continue;
    const evidence = evidenceFor(url, host, path, repo, textual, outboundLinks.length);
    if (evidence) hits.set(entity, { entity, kind: kindFor(textLower, host + path), evidence, url });
  }
  return [...hits.values()];
}
