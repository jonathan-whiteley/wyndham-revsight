/** Formatting helpers: Genie returns every value as a string, so format by column name. */

export type ColumnKind = 'currency' | 'percent' | 'index' | 'integer' | 'decimal' | 'date' | 'text';

const NUMERIC_TYPES = ['INT', 'LONG', 'BIGINT', 'SHORT', 'DOUBLE', 'FLOAT', 'DECIMAL'];

/** Formats declared in the metric views (GET /api/formats), by lower-case measure name. They win over the name rules. */
let mvFormats: Record<string, ColumnKind> = {};

export function setMeasureFormats(formats: Record<string, { type?: string }>) {
  const m: Record<string, ColumnKind> = {};
  for (const [name, f] of Object.entries(formats || {})) {
    const t = String(f?.type || '').toLowerCase();
    const kind: ColumnKind | null = t.startsWith('percent') ? 'percent' : t === 'currency' ? 'currency' : t === 'number' ? 'decimal' : null;
    if (kind) m[name.trim().toLowerCase()] = kind;
  }
  mvFormats = m;
}

fetch('/api/formats').then(r => (r.ok ? r.json() : {})).then(setMeasureFormats).catch(() => {});

export function columnKind(name: string, type = ''): ColumnKind {
  const declared = mvFormats[String(name).trim().toLowerCase()];
  if (declared) return declared;
  // Fallback name rules. Spaces count as separators: "RevPAR Chg Pct" -> rev_par_chg_pct (percent, not currency)
  const n = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[\s-]+/g, '_').toLowerCase();
  const t = type.toUpperCase();
  // Identifiers display as-is: site 4217, not 4,217
  if (/(^|_)(id|number|num|nbr|code|zip)$/.test(n)) return 'text';
  if (/^(year|quarter|fiscal_year)$/.test(n)) return 'text';
  if (t === 'BOOLEAN') return 'text';
  if (t === 'DATE' || t === 'TIMESTAMP' || /(^|_)(date|week|month|week_start|booking_week)($|_)/.test(n)) return 'date';
  if (/(^|_)(rgi|mpi|ari)(_|$)/.test(n)) return 'index';
  if (/(occupancy|occ$|_pct|pct_|percent|share)/.test(n)) return 'percent';
  // Counts of things are never money: rooms_sold, site_count, missing_days
  const isCount = /^(no|num|n|count|missing)_|_(count|cnt)$|(^|_)(rooms|sites|stores|transactions|orders)(_|$)/.test(n);
  // rev as a whole word: rev_change, rm_rev_ty (but not "review")
  if (!isCount && /(revpar|adr|revenue|(^|_)rev(_|$)|rate|sales|cost|profit|amount|dollars|spend)/.test(n)) return 'currency';
  if (/change/.test(n)) return 'percent';
  if (NUMERIC_TYPES.some(x => t.startsWith(x))) {
    return t.startsWith('INT') || t.startsWith('LONG') || t.startsWith('BIGINT') || t.startsWith('SHORT') ? 'integer' : 'decimal';
  }
  return 'text';
}

export function isNumericKind(k: ColumnKind) {
  return k !== 'text' && k !== 'date';
}

/**
 * Percent columns hold fractions (0.873) or points (87.3, when the SQL multiplies by 100). Decide once per
 * column, never per value: in a points column 0.87 is 0.87%, not 87%. Returns 100 for fractions, else 1.
 */
export function percentScale(values: Iterable<unknown>): number {
  let seen = false;
  for (const v of values) {
    if (v === null || v === undefined || v === '') continue;
    const x = Number(v);
    if (!Number.isFinite(x)) continue;
    if (Math.abs(x) > 1.5) return 1;
    seen = true;
  }
  return seen ? 100 : 1;
}

/** scale: percentScale of the value's column; without it a percent is guessed from the value alone. */
export function formatValue(v: unknown, kind: ColumnKind, scale?: number): string {
  if (v === null || v === undefined || v === '') return '';
  const s = String(v);
  if (!isNumericKind(kind)) {
    if (s === 'true') return 'Yes';
    if (s === 'false') return 'No';
    if (kind === 'date' && /^\d{4}-\d{2}-\d{2}/.test(s)) return formatDate(s.slice(0, 10));
    return s;
  }
  const x = Number(s);
  if (!Number.isFinite(x)) return s;
  switch (kind) {
    case 'currency':
      return x.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: Math.abs(x) >= 100000 ? 0 : 2 });
    case 'percent':
      return `${(x * (scale ?? (Math.abs(x) <= 1.5 ? 100 : 1))).toFixed(2)}%`;
    case 'index':
      return x.toFixed(1);
    case 'integer':
      return Math.round(x).toLocaleString('en-US');
    default:
      return Math.abs(x) >= 1000 ? x.toLocaleString('en-US', { maximumFractionDigits: 0 }) : x.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }
}

/** Parse YYYY-MM-DD as a local calendar date (new Date('2026-10-04') would shift by timezone). */
export function parseLocalDate(s: string): Date {
  const [y, m, d] = s.slice(0, 10).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

export function formatDate(s: string, withYear = true): string {
  const d = parseLocalDate(s);
  return d.toLocaleDateString('en-US', withYear ? { month: 'short', day: 'numeric', year: 'numeric' } : { month: 'short', day: 'numeric' });
}

export function prettyLabel(col: string): string {
  if (/\s/.test(col.trim())) return col.trim(); // metric view measure names ("RevPAR Chg Pct") show exactly
  const special: Record<string, string> = { revpar: 'RevPAR', adr: 'ADR', rgi: 'RGI', mpi: 'MPI', ari: 'ARI', comp_revpar: 'Comp RevPAR', comp_adr: 'Comp ADR', site_id: 'Site', yoy_change: 'YoY change' };
  if (special[col]) return special[col];
  return col.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).replace('Revpar', 'RevPAR').replace('Adr', 'ADR');
}
