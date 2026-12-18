import { DragEvent, useEffect, useMemo, useRef, useState } from 'react';
import { FileSpreadsheet, Grid3x3, Loader2, Play, X } from 'lucide-react';
import { Turn } from '../lib/genie';
import { Field } from '../lib/api';
import { Agg, buildPivot, PivotSpec, PivotTable } from '../lib/pivot';
import { columnKind, formatValue, isNumericKind, percentScale, prettyLabel } from '../lib/format';

export type Zone = 'rows' | 'cols' | 'values';

/** A field headed for a pivot zone: dropped there, or checked in the field rail (measures to Values, dimensions to Rows). */
export interface Placement {
  field: Field;
  zone: Zone;
}

export const railZone = (f: Field): Zone => (f.kind === 'measure' ? 'values' : 'rows');

interface Props {
  turn: Turn | null;
  fields: Field[];
  busy: boolean;
  /** Fields waiting for Go: dropped here (or checked in the rail) but not in the current result. */
  queued: Placement[];
  onQueueField: (p: Placement) => void;
  onUnqueueField: (name: string) => void;
  onGo: () => void;
  /** Fields sent with Go; placed once Genie's answer lands (or at once if this result already has them). */
  placements: Placement[];
  onPlacementsApplied: () => void;
  onExport: (pivot: { spec: PivotSpec; table: PivotTable } | null) => Promise<void>;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Match a metric-view field to a result column; Genie often aliases (avg_rgi, market_name, total_room_revenue). */
export function matchColumn(columns: { name: string }[], name: string, label = ''): string | null {
  const targets = [norm(name), norm(label)].filter(Boolean);
  const exact = columns.find(c => targets.includes(norm(c.name)));
  if (exact) return exact.name;
  const n = norm(name);
  const loose = columns
    .filter(c => {
      const cn = norm(c.name);
      // "revpar" must not grab "comp_revpar" (and vice versa)
      if (cn.includes('comp') !== n.includes('comp')) return false;
      return cn.startsWith(n) || cn.endsWith(n);
    })
    .sort((a, b) => a.name.length - b.name.length);
  return loose[0]?.name || null;
}

const autoZone = (name: string, type?: string): Zone =>
  isNumericKind(columnKind(name, type)) && !/^(year|quarter)$/.test(name) ? 'values' : 'rows';

/** Put each placement's column into its zone (moving it if it's elsewhere). */
function applyPlacements(spec: PivotSpec, columns: { name: string; type: string }[], placements: Placement[]): PivotSpec {
  const next = { ...spec, rows: [...spec.rows], cols: [...spec.cols], values: [...spec.values] };
  for (const p of placements) {
    const col = matchColumn(columns, p.field.name, p.field.label);
    if (!col) continue;
    (['rows', 'cols', 'values'] as Zone[]).forEach(z => (next[z] = next[z].filter(x => x !== col)));
    next[p.zone] = [...next[p.zone], col];
  }
  return next;
}

/** Guess a sensible starting layout: text dims in rows, a date/week column across, first measure as values. */
function defaultSpec(cols: { name: string; type: string }[]): PivotSpec {
  const kinds = cols.map(c => columnKind(c.name, c.type));
  const dateCol = cols.find((_, i) => kinds[i] === 'date' || cols[i].name === 'year');
  const textCols = cols.filter((c, i) => kinds[i] === 'text' && c !== dateCol);
  const measure = cols.find((c, i) => isNumericKind(kinds[i]) && !/^(year|quarter)$/.test(c.name));
  const rows = textCols.slice(0, 2).map(c => c.name);
  return {
    // A plain trend (date + measure) pivots by date down the rows; otherwise dates go across.
    rows: rows.length ? rows : dateCol ? [dateCol.name] : [],
    cols: rows.length && dateCol ? [dateCol.name] : [],
    values: measure ? [measure.name] : [],
    agg: /(rgi|mpi|ari|revpar|adr|occupancy)/.test(measure?.name || '') ? 'avg' : 'sum',
  };
}

export default function PivotPanel({
  turn,
  fields,
  busy: genieBusy,
  queued,
  onQueueField,
  onUnqueueField,
  onGo,
  placements,
  onPlacementsApplied,
  onExport,
}: Props) {
  const r = turn?.result;
  const columns = r?.columns || [];
  const [spec, setSpec] = useState<PivotSpec>({ rows: [], cols: [], values: [], agg: 'avg' });
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState<Zone | null>(null);

  // The result the pivot showed last (columns, start time), to spot what a newer follow-up added.
  const prevColumns = useRef<string[]>([]);
  const prevStarted = useRef(0);

  // New result: keep the fields already placed that still exist, else guess a layout; add columns the
  // follow-up brought (measures to Values, dimensions to Rows); then place dropped fields where they were dropped.
  useEffect(() => {
    if (!r) return;
    // Only a newer answer adds columns; pointing the pivot at an earlier answer just keeps the layout.
    const before = turn && turn.startedAt > prevStarted.current ? prevColumns.current : [];
    prevColumns.current = r.columns.map(c => c.name);
    prevStarted.current = Math.max(prevStarted.current, turn?.startedAt || 0);
    setSpec(prev => {
      const has = (n: string) => r.columns.some(c => c.name === n);
      const kept = { ...prev, rows: prev.rows.filter(has), cols: prev.cols.filter(has), values: prev.values.filter(has) };
      const keep = kept.rows.length && kept.values.length;
      const next = keep ? kept : defaultSpec(r.columns);
      if (keep && before.length) {
        const dropped = new Set(placements.map(p => matchColumn(r.columns, p.field.name, p.field.label)));
        for (const c of r.columns) {
          if (before.includes(c.name) || dropped.has(c.name)) continue;
          const zone = autoZone(c.name, c.type);
          next[zone] = [...next[zone], c.name];
        }
      }
      return applyPlacements(next, r.columns, placements);
    });
    if (placements.length) onPlacementsApplied();
  }, [turn?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Go with only fields this result already has: no query runs, so place them now.
  // (When Go does ask Genie, busy is already true here and the new answer places them above.)
  useEffect(() => {
    if (!r || genieBusy || !placements.length) return;
    if (!placements.every(p => matchColumn(columns, p.field.name, p.field.label))) return;
    setSpec(s => applyPlacements(s, columns, placements));
    onPlacementsApplied();
  }, [placements]); // eslint-disable-line react-hooks/exhaustive-deps

  const table = useMemo(() => (r ? buildPivot(columns.map(c => c.name), r.rows, spec) : null), [r, spec, columns]);
  const used = new Set([...spec.rows, ...spec.cols, ...spec.values]);
  // Each value column keeps its own unit (occupancy %, ADR $) when several measures are pivoted.
  const valueOf = (colKey: string) => (spec.values.length > 1 ? colKey.split(' · ').pop() || '' : spec.values[0] || '');
  const kindOf = (name: string) => columnKind(name, columns.find(c => c.name === name)?.type);
  const valueKinds = (table?.colKeys || []).map(ck => kindOf(valueOf(ck)));
  // Fraction or points, from the source column (an average keeps its scale).
  const scaleOf = (name: string) => {
    const i = columns.findIndex(c => c.name === name);
    return i < 0 || !r ? undefined : percentScale(r.rows.map(row => row[i]));
  };
  const valueScales = (table?.colKeys || []).map(ck => scaleOf(valueOf(ck)));
  const colLabel = (ck: string) => {
    if (spec.values.length <= 1) return formatValue(ck, columnKind(spec.cols[0] || '')) || ck;
    const parts = ck.split(' · ');
    const name = parts.pop() || '';
    const base = parts.join(' · ');
    return [base && (formatValue(base, columnKind(spec.cols[0] || '')) || base), prettyLabel(name)].filter(Boolean).join(' · ');
  };
  // Row labels: dates as Oct 4, 2026 and booleans as Yes/No, like the result table.
  const rowKinds = spec.rows.map(n => columnKind(n, columns.find(c => c.name === n)?.type));

  const add = (zone: Zone, name: string) => {
    if (!columns.some(c => c.name === name)) return;
    setSpec(s => ({
      ...s,
      rows: s.rows.filter(x => x !== name),
      cols: s.cols.filter(x => x !== name),
      values: s.values.filter(x => x !== name),
      [zone]: [...s[zone].filter(x => x !== name), name],
    }));
  };
  const remove = (zone: Zone, name: string) => setSpec(s => ({ ...s, [zone]: s[zone].filter(x => x !== name) }));
  const onDrop = (zone: Zone) => (e: DragEvent) => {
    e.preventDefault();
    setOver(null);
    const name = e.dataTransfer.getData('text/column') || e.dataTransfer.getData('text/plain');
    const field = fields.find(f => f.name === name);
    // Already in this result: re-shape locally, no re-query.
    const col = matchColumn(columns, name, field?.label);
    if (col) {
      if (field) onUnqueueField(field.name);
      return add(zone, col);
    }
    // Not in the result yet: queue it for this zone; Go asks Genie for every queued field at once.
    if (field) onQueueField({ field, zone });
  };

  const zoneBox = (zone: Zone, label: string) => (
    <div>
      <p className="font-medium text-text-secondary mb-1.5">{label}</p>
      <div
        onDragOver={e => {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
          if (over !== zone) setOver(zone);
        }}
        onDragLeave={() => setOver(null)}
        onDrop={onDrop(zone)}
        className={`min-h-[40px] rounded-xl border-2 border-dashed p-2 flex flex-wrap gap-1.5 transition-colors ${
          over === zone ? 'border-wyndham-blue bg-wyndham-blue/10' : zone === 'values' ? 'border-wyndham-blue/40 bg-wyndham-blue/5' : 'border-gray-200'
        }`}
      >
        {spec[zone].map(n => (
          <span key={n} className={`px-2.5 py-1 rounded-lg text-white flex items-center gap-1 ${zone === 'values' ? 'bg-wyndham-navy' : 'bg-wyndham-blue'}`}>
            {prettyLabel(n)}
            <button onClick={() => remove(zone, n)} aria-label={`Remove ${n}`}>
              <X className="w-3 h-3" />
            </button>
          </span>
        ))}
        {placements.filter(p => p.zone === zone).map(p => (
          <span key={p.field.name} className="px-2.5 py-1 rounded-lg border border-dashed border-wyndham-blue text-wyndham-blue flex items-center gap-1">
            <Loader2 className="w-3 h-3 animate-spin" />
            {p.field.label}
          </span>
        ))}
        {/* A queued field this answer already has in this zone is shown once, as the placed chip. */}
        {queued.filter(p => p.zone === zone && !spec[zone].includes(matchColumn(columns, p.field.name, p.field.label) || '')).map(p => (
          <span
            key={p.field.name}
            draggable
            onDragStart={e => e.dataTransfer.setData('text/column', p.field.name)}
            title="Queued: press Go to fetch it, or drag it to another zone"
            className="px-2.5 py-1 rounded-lg border border-dashed border-wyndham-blue/60 text-wyndham-blue bg-white flex items-center gap-1 cursor-grab"
          >
            {p.field.label}
            <button onClick={() => onUnqueueField(p.field.name)} aria-label={`Remove ${p.field.label}`}>
              <X className="w-3 h-3" />
            </button>
          </span>
        ))}
        {!spec[zone].length && ![...placements, ...queued].some(p => p.zone === zone) && <span className="text-text-tertiary px-1 py-1">drop a field</span>}
      </div>
    </div>
  );

  return (
    <div className="bg-white rounded-2xl border border-gray-100 shadow-soft p-5 sticky top-24">
      <div className="flex items-center gap-3 mb-4">
        <div className="w-10 h-10 rounded-xl bg-wyndham-blue/10 flex items-center justify-center text-wyndham-blue">
          <Grid3x3 className="w-5 h-5" />
        </div>
        <div>
          <h3 className="font-semibold">Pivot</h3>
          <p className="text-xs text-text-secondary">Re-shape instantly, no re-query</p>
        </div>
      </div>

      <div className="space-y-3 text-xs">
        {zoneBox('rows', 'Rows')}
        {zoneBox('cols', 'Columns')}
        {zoneBox('values', 'Values')}
      </div>
      {queued.length > 0 && (
        <button
          onClick={onGo}
          disabled={genieBusy}
          title={genieBusy ? 'Genie is still answering' : 'Ask Genie for every queued field in one query'}
          className="w-full mt-3 py-2 rounded-xl bg-wyndham-blue text-white text-xs font-medium flex items-center justify-center gap-1.5 disabled:opacity-50"
        >
          <Play className="w-3.5 h-3.5" />
          Go · fetch {queued.length} queued field{queued.length > 1 ? 's' : ''}
        </button>
      )}
      <p className="text-[11px] text-text-tertiary mt-2">
        Drag any field from the left. Fields already in the answer re-shape instantly; new ones wait here until you press Go, then Genie fetches them all in one query.
      </p>

      {r && (
        <>

          <div className="mt-3 flex flex-wrap gap-1.5 text-[11px]">
            {columns.filter(c => !used.has(c.name)).map(c => (
              <button
                key={c.name}
                draggable
                onDragStart={e => e.dataTransfer.setData('text/column', c.name)}
                onClick={() => add(autoZone(c.name, c.type), c.name)}
                className="px-2 py-0.5 rounded-md bg-surface-secondary text-text-secondary hover:text-wyndham-blue"
              >
                + {prettyLabel(c.name)}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2 mt-3 text-xs">
            <span className="text-text-secondary">Aggregate</span>
            <select value={spec.agg} onChange={e => setSpec(s => ({ ...s, agg: e.target.value as Agg }))} className="px-2 py-1 rounded-lg bg-surface-secondary outline-none">
              <option value="avg">Avg</option>
              <option value="sum">Sum</option>
              <option value="min">Min</option>
              <option value="max">Max</option>
            </select>
          </div>

          <p className="text-xs font-medium text-text-secondary mt-4 mb-1.5">Preview</p>
          <div className="overflow-auto max-h-80 rounded-xl border border-gray-100">
            {table ? (
              <table className="w-full text-[11px]">
                <thead className="bg-surface-secondary text-text-secondary sticky top-0">
                  <tr>
                    {table.header.map((h, i) => (
                      <th key={i} className={`px-2 py-1.5 font-medium whitespace-nowrap ${i < table.rowFieldCount ? 'text-left' : 'text-right'}`}>
                        {i < table.rowFieldCount ? prettyLabel(h) : colLabel(h)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-50">
                  {table.body.slice(0, 60).map((row, j) => (
                    <tr key={j}>
                      {row.map((v, k) => (
                        <td key={k} className={`px-2 py-1.5 whitespace-nowrap ${k < table.rowFieldCount ? '' : 'text-right tabular-nums'}`}>
                          {k < table.rowFieldCount ? formatValue(v, rowKinds[k]) : formatValue(v, valueKinds[k - table.rowFieldCount], valueScales[k - table.rowFieldCount])}
                        </td>
                      ))}
                    </tr>
                  ))}
                  {table.totals && (
                    <tr className="bg-gray-50 font-medium">
                      {table.totals.map((v, k) => (
                        <td key={k} className={`px-2 py-1.5 whitespace-nowrap ${k < table.rowFieldCount ? '' : 'text-right tabular-nums'}`}>
                          {k < table.rowFieldCount ? v : formatValue(v, valueKinds[k - table.rowFieldCount], valueScales[k - table.rowFieldCount])}
                        </td>
                      ))}
                    </tr>
                  )}
                </tbody>
              </table>
            ) : (
              <p className="p-3 text-text-tertiary text-xs">Add at least one Row and one Value.</p>
            )}
          </div>
          {table && table.body.length > 60 && <p className="text-[11px] text-text-tertiary mt-1">Preview shows 60 of {table.body.length} rows; export includes all.</p>}

          <button
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await onExport(table ? { spec, table } : null);
              } finally {
                setBusy(false);
              }
            }}
            className="w-full mt-4 py-3 rounded-xl wyndham-gradient text-white text-sm font-medium flex items-center justify-center gap-2 shadow-soft disabled:opacity-60"
          >
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileSpreadsheet className="w-4 h-4" />}
            Export to Excel
          </button>
          <p className="text-[11px] text-text-tertiary mt-2 text-center">Pivot · Data · Query sheets (question, SQL, data as of)</p>
        </>
      )}
    </div>
  );
}
