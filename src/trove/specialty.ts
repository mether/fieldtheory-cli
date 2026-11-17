import type { DatabaseSync } from 'node:sqlite';
import type { KindGroup } from './component-kinds.js';

// A system's specialty, measured from its component map rather than written by hand or by a model.

const STACK: Array<[string, RegExp]> = [
  ['Motion', /^(?:motion|framer-motion)$/],
  ['GSAP', /^gsap$/],
  ['WebGL/3D', /^(?:three|@react-three\/.+|ogl|postprocessing)$/],
  ['Charts', /^(?:recharts|d3(?:-.+)?|@visx\/.+|echarts(?:-for-react)?|chart\.js)$/],
  ['Base UI', /^@base-ui(?:-components)?\/react$/],
  ['Radix', /^(?:radix-ui|@radix-ui\/.+)$/],
  ['React Aria', /^(?:react-aria(?:-components)?)$/],
  ['AI SDK', /^(?:ai|@ai-sdk\/.+)$/],
];

export interface ComponentRow {
  kind: string | null;
  group: KindGroup | null;
  type: string;
  dependencies: string[];
  isPro: boolean;
}

export interface Specialty {
  items: number;
  groups: Partial<Record<KindGroup | 'other', number>>;
  /** Kinds this system has far more of than the average system: its specialty. */
  standout: string[];
  stack: string[];
  blocksShare: number;
  proShare: number;
}

/**
 * `overall` is each kind's share of all items across systems. A kind stands out when it is at least
 * 2x more common here than overall and the system has at least 5 of it.
 */
export function specialtyOf(rows: ComponentRow[], overall: Map<string, number>): Specialty {
  const groups: Specialty['groups'] = {};
  const kinds = new Map<string, number>();
  const deps = new Map<string, number>();
  for (const row of rows) {
    const g = row.group ?? 'other';
    groups[g] = (groups[g] ?? 0) + 1;
    if (row.kind) kinds.set(row.kind, (kinds.get(row.kind) ?? 0) + 1);
    for (const dep of new Set(row.dependencies.map((d) => d.replace(/(?<=.)@.*$/, '')))) deps.set(dep, (deps.get(dep) ?? 0) + 1);
  }
  const n = rows.length || 1;
  const standout = [...kinds]
    .map(([kind, count]) => ({ kind, count, lift: count / n / (overall.get(kind) ?? 1) }))
    .filter((k) => k.count >= 5 && k.lift >= 2)
    .sort((a, b) => b.lift * Math.log(b.count) - a.lift * Math.log(a.count))
    .slice(0, 3)
    .map((k) => k.kind);
  const stack = STACK.filter(([, re]) => {
    const uses = [...deps].filter(([dep]) => re.test(dep)).reduce((sum, [, c]) => sum + c, 0);
    return uses >= Math.max(2, n * 0.05);
  }).map(([label]) => label);
  return {
    items: rows.length,
    groups,
    standout,
    stack,
    blocksShare: rows.filter((r) => r.type === 'block' || r.type === 'page').length / n,
    proShare: rows.filter((r) => r.isPro).length / n,
  };
}

/** Computes every mapped system's specialty and stores it in facts_json.specialty. Returns the number of systems. */
export function applySpecialties(db: DatabaseSync): number {
  const rows = db.prepare('SELECT resource_id, kind, kind_group, type, dependencies_json, is_pro FROM components').all() as Array<{
    resource_id: number; kind: string | null; kind_group: KindGroup | null; type: string; dependencies_json: string; is_pro: number;
  }>;
  const bySystem = new Map<number, ComponentRow[]>();
  const kindCounts = new Map<string, number>();
  for (const r of rows) {
    const list = bySystem.get(r.resource_id) ?? [];
    list.push({ kind: r.kind, group: r.kind_group, type: r.type, dependencies: JSON.parse(r.dependencies_json) as string[], isPro: r.is_pro === 1 });
    bySystem.set(r.resource_id, list);
    if (r.kind) kindCounts.set(r.kind, (kindCounts.get(r.kind) ?? 0) + 1);
  }
  const overall = new Map([...kindCounts].map(([k, c]) => [k, c / (rows.length || 1)]));
  const update = db.prepare("UPDATE resources SET facts_json = json_set(facts_json, '$.specialty', json(?)) WHERE id = ?");
  for (const [id, list] of bySystem) update.run(JSON.stringify(specialtyOf(list, overall)), id);
  return bySystem.size;
}
