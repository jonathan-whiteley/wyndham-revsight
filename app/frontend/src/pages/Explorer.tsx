import { FormEvent, useEffect, useRef, useState } from 'react';
import { ArrowUp, Check, ChevronDown, GitBranch, Layers, Loader2, MessageSquareText, Play, RotateCcw, Sparkles, X } from 'lucide-react';
import { apiClient, Field, FieldGroup, Model, ModelKey } from '../lib/api';
import { GenieThreads } from '../lib/genie';
import { downloadXlsx } from '../lib/export';
import { readCache, writeCache } from '../lib/cache';
import { batchQuestion } from '../lib/batch';
import ResultCard from '../components/ResultCard';
import PivotPanel, { matchColumn, Placement, railZone } from '../components/PivotPanel';

interface Props {
  model: ModelKey;
  models: Model[];
  onModelChange: (m: ModelKey) => void;
  genie: GenieThreads;
  dataAsOf: string;
  pending: { model: ModelKey; question: string; nonce: number } | null;
  onPendingConsumed: () => void;
  onSwitchAndAsk: (target: ModelKey, question: string) => void;
}

export default function Explorer({ model, models, onModelChange, genie, dataAsOf, pending, onPendingConsumed, onSwitchAndAsk }: Props) {
  const [fields, setFields] = useState<FieldGroup[]>([]);
  const [fieldsState, setFieldsState] = useState<{ loading: boolean; error?: string }>({ loading: true });
  const [question, setQuestion] = useState('');
  const [samples, setSamples] = useState<string[]>([]);
  const [activeTurnId, setActiveTurnId] = useState<Record<ModelKey, string | null>>({});
  const [placementsByModel, setPlacements] = useState<Record<ModelKey, Placement[]>>({});
  // Fields checked in the rail or dropped in the pivot, waiting for Go (one Genie query for all of them).
  const [queuedByModel, setQueued] = useState<Record<ModelKey, Placement[]>>({});
  const bottom = useRef<HTMLDivElement>(null);

  const turns = genie.threads[model]?.turns || [];
  const placements = placementsByModel[model] || [];
  const queued = queuedByModel[model] || [];
  const current = models.find(m => m.key === model);
  const other = models.find(m => m.key !== model);
  const busy = turns.some(t => t.status === 'pending');
  const activeTurn = turns.find(t => t.id === activeTurnId[model]) || [...turns].reverse().find(t => t.status !== 'error' && t.result?.columns.length) || null;

  // Show the last-known fields and starters for this agent at once, then refresh them.
  useEffect(() => {
    setFields(readCache<FieldGroup[]>(`fields:${model}`) || []);
    setSamples(readCache<string[]>(`samples:${model}`) || []);
    setFieldsState({ loading: true });
    if (!model) return;
    apiClient
      .getFields(model)
      .then(d => {
        if (d.groups.length) {
          setFields(d.groups);
          writeCache(`fields:${model}`, d.groups);
        }
        setFieldsState({ loading: false, error: d.groups.length ? undefined : d.error || 'The metric view has no columns you can see.' });
      })
      .catch(e => setFieldsState({ loading: false, error: e instanceof Error ? e.message : String(e) }));
    apiClient
      .getSamples(model)
      .then(qs => {
        setSamples(qs);
        writeCache(`samples:${model}`, qs);
      })
      .catch(() => undefined);
  }, [model]); // eslint-disable-line react-hooks/exhaustive-deps

  // If the re-query fails or returns no table, drop the waiting placeholders instead of spinning forever.
  const last = turns[turns.length - 1];
  useEffect(() => {
    if (last && last.status !== 'pending' && !(last.status === 'done' && last.result?.columns.length) && placements.length) {
      setPlacements(s => ({ ...s, [model]: [] }));
    }
  }, [last?.id, last?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [turns.length]);

  // A question handed over from the "switch to <model> and ask again" chip.
  useEffect(() => {
    if (pending && pending.model === model) {
      send(pending.question);
      onPendingConsumed();
    }
  }, [pending, model]); // eslint-disable-line react-hooks/exhaustive-deps

  const send = (q: string) => {
    const text = q.trim();
    if (!text) return;
    setQuestion('');
    setActiveTurnId(s => ({ ...s, [model]: null }));
    genie.ask(model, model, text);
  };

  const setQueue = (fn: (q: Placement[]) => Placement[]) => setQueued(s => ({ ...s, [model]: fn(s[model] || []) }));
  const isQueued = (name: string) => queued.some(q => q.field.name === name);
  // Clicking a rail chip checks it on or off and shows it queued in its pivot zone; nothing runs until Go.
  const toggleField = (f: Field) =>
    setQueue(q => (q.some(x => x.field.name === f.name) ? q.filter(x => x.field.name !== f.name) : [...q, { field: f, zone: railZone(f) }]));
  // Dropping into a pivot zone queues it for that zone (re-dropping moves it).
  const queueField = (p: Placement) => setQueue(q => [...q.filter(x => x.field.name !== p.field.name), p]);
  const unqueueField = (name: string) => setQueue(q => q.filter(x => x.field.name !== name));

  /** Go: one Genie question for every queued field (plus anything typed); the pivot places each field when it lands. */
  const go = () => {
    if (busy) return;
    const text = question.trim();
    if (!queued.length) return send(text);
    // Fields the shown answer already has don't need Genie; they're just placed.
    const cols = activeTurn?.result?.columns || [];
    const missing = queued.filter(q => !matchColumn(cols, q.field.name, q.field.label)).map(q => q.field);
    setPlacements(s => ({ ...s, [model]: queued }));
    setQueue(() => []);
    if (!missing.length && !text) return;
    const batch = missing.length
      ? batchQuestion(missing, turns.length > 0 || !!text, { measure: current?.starter_measure, dimension: current?.starter_dimension })
      : '';
    send([text.replace(/[.\s]+$/, ''), batch].filter(Boolean).join('. '));
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    go();
  };

  return (
    <div className="grid grid-cols-12 gap-5">
      {/* Left rail: data model + routing + fields */}
      <aside className="col-span-2">
        <div className="bg-white rounded-2xl border border-gray-100 shadow-soft p-4 sticky top-24 max-h-[calc(100vh-7rem)] overflow-y-auto">
          {models.length > 1 && (
            <>
              <label className="text-[11px] font-medium text-text-tertiary uppercase tracking-wide">Data model</label>
              <div className="relative mt-1.5 mb-3">
                <select
                  value={model}
                  onChange={e => onModelChange(e.target.value as ModelKey)}
                  className="w-full appearance-none rounded-xl border border-gray-200 bg-white pl-3 pr-8 py-2.5 text-sm font-medium text-text-primary focus:ring-2 focus:ring-wyndham-blue outline-none"
                >
                  {models.map(m => (
                    <option key={m.key} value={m.key}>
                      {m.label}
                    </option>
                  ))}
                </select>
                <ChevronDown className="w-4 h-4 text-text-secondary absolute right-2.5 top-3 pointer-events-none" />
              </div>
            </>
          )}

          {current && (
            <div className="rounded-xl bg-wyndham-blue/5 border border-wyndham-blue/10 p-3 mb-4 text-[11px]">
              <div className="flex items-center gap-1.5 font-medium text-wyndham-blue mb-1">
                <GitBranch className="w-3.5 h-3.5" />
                Routed to Genie agent
              </div>
              <p className="text-text-primary font-medium">{current.agent_name}</p>
              {current.metric_view && <p className="text-text-secondary font-mono mt-0.5 break-all">{current.metric_view}</p>}
              {current.grain && <p className="text-text-tertiary mt-1">Grain: {current.grain}</p>}
              {current.error && <p className="text-amber-700 mt-1">You can't open this Genie agent yet. Ask its owner for CAN VIEW or CAN RUN.</p>}
            </div>
          )}

          <h3 className="font-semibold text-sm mb-1">Fields</h3>
          <p className="text-[11px] text-text-tertiary mb-3">Check fields (or drag them into a pivot zone), then press Go to fetch them in one query.</p>
          {!fields.length && fieldsState.loading && (
            <p className="flex items-center gap-1.5 text-[11px] text-text-tertiary mb-4">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              Loading fields from {current?.metric_view || 'the metric view'}…
            </p>
          )}
          {!fields.length && !fieldsState.loading && fieldsState.error && (
            <p className="text-[11px] text-amber-700 mb-4 break-words">Couldn't load the fields: {fieldsState.error}</p>
          )}
          {fields.map(g => (
            <div key={g.label} className="mb-4">
              <p className="text-[11px] font-medium text-text-tertiary uppercase tracking-wide mb-1.5">{g.label}</p>
              <div className="flex flex-wrap gap-1.5">
                {g.fields.map(f => {
                  const on = isQueued(f.name);
                  return (
                    <button
                      key={f.name}
                      draggable
                      onDragStart={e => e.dataTransfer.setData('text/column', f.name)}
                      onClick={() => toggleField(f)}
                      aria-pressed={on}
                      title={[f.description, on ? 'Queued: click to remove' : 'Click to queue; press Go to fetch'].filter(Boolean).join('\n')}
                      className={`chip text-xs px-2.5 py-1 rounded-lg transition-colors flex items-center gap-1 ${
                        f.kind === 'measure'
                          ? 'bg-wyndham-navy text-white hover:bg-wyndham-blue-dark'
                          : 'bg-wyndham-blue/10 text-wyndham-blue hover:bg-wyndham-blue hover:text-white'
                      } ${on ? 'ring-2 ring-offset-1 ring-wyndham-blue' : ''}`}
                    >
                      {on && <Check className="w-3 h-3" />}
                      {f.label}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
          <div className="rounded-xl bg-surface-secondary p-3 text-[11px] text-text-secondary">
            <div className="flex items-center gap-1.5 font-medium text-text-primary mb-1">
              <Layers className="w-3.5 h-3.5 text-wyndham-blue" />
              Semantic layer
            </div>
            Measures are defined once in the Unity Catalog metric view, so every answer uses the same RevPAR.
          </div>
        </div>
      </aside>

      {/* Thread */}
      <div className="col-span-7 flex flex-col gap-4 min-h-[calc(100vh-7rem)]">
        <div className="flex items-center gap-2 text-xs text-text-secondary px-1">
          <MessageSquareText className="w-3.5 h-3.5 text-wyndham-blue" />
          Thread with <b className="text-text-primary">{current?.agent_name || 'Genie'}</b>
          {models.length > 1 && <span className="text-text-tertiary">· each data model keeps its own thread; switch back to resume</span>}
        </div>

        {!turns.length && (
          <div className="bg-white rounded-2xl border border-gray-100 shadow-soft p-8">
            <div className="w-12 h-12 rounded-2xl wyndham-gradient flex items-center justify-center mb-4">
              <Sparkles className="w-6 h-6 text-white" />
            </div>
            <h2 className="text-lg font-semibold">Build a report from scratch</h2>
            <p className="text-sm text-text-secondary mt-1 mb-5">
              Ask in plain English, or check fields on the left and press Go to build the report in one query.
              {current?.metric_view && (
                <>
                  {' '}
                  Genie writes the SQL against <span className="font-mono text-xs">{current.metric_view}</span>.
                </>
              )}
            </p>
            <div className="flex flex-col gap-2">
              {samples.map(q => (
                <button
                  key={q}
                  onClick={() => send(q)}
                  className="text-left text-sm px-4 py-3 rounded-xl border border-gray-200 hover:border-wyndham-blue hover:text-wyndham-blue"
                >
                  {q}
                </button>
              ))}
            </div>
          </div>
        )}

        {turns.map((t, i) => (
          <div key={t.id}>
            <ResultCard
              turn={t}
              index={i + 1}
              agentName={current?.agent_name || 'Genie'}
              active={activeTurn?.id === t.id}
              manyTables={turns.filter(x => x.result?.columns.length).length > 1}
              otherModelLabel={other?.label}
              onSwitchModel={q => {
                if (!other) return;
                // The other agent starts a fresh conversation, so carry the earlier questions as context.
                const context = turns
                  .slice(0, i)
                  .map(x => x.question)
                  .join('; then ');
                onSwitchAndAsk(other.key, context ? `${q} (context: ${context})` : q);
              }}
              onPivot={() => {
                // Pivot an earlier answer: fields still waiting for a re-query no longer apply.
                setActiveTurnId(s => ({ ...s, [model]: t.id }));
                setPlacements(s => ({ ...s, [model]: [] }));
              }}
              onExport={() => downloadXlsx(t, current?.agent_name || 'Genie', dataAsOf, null, current?.metric_view)}
              onRerun={() => genie.rerun(model, t)}
            />
          </div>
        ))}
        <div ref={bottom} />
        {/* Composer: sticky at the bottom of the thread column, so it never covers the side panels */}
        <div className="sticky bottom-0 z-40 mt-auto pt-3 pb-4 bg-gradient-to-t from-surface-secondary via-surface-secondary">
          <form onSubmit={onSubmit} className="bg-white rounded-2xl border border-gray-100 shadow-medium p-3">
            {queued.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 mb-3 pb-3 border-b border-gray-100 text-xs">
                <span className="text-text-tertiary mr-1">Queued for Go:</span>
                {queued.map(q => (
                  <span key={q.field.name} className="px-2 py-0.5 rounded-lg border border-dashed border-wyndham-blue/50 text-wyndham-blue flex items-center gap-1">
                    {q.field.label}
                    <span className="text-text-tertiary">→ {q.zone === 'cols' ? 'Columns' : q.zone === 'rows' ? 'Rows' : 'Values'}</span>
                    <button type="button" onClick={() => unqueueField(q.field.name)} aria-label={`Remove ${q.field.label}`}>
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
                <button type="button" onClick={() => setQueue(() => [])} className="ml-auto text-text-tertiary hover:text-text-primary">
                  Clear
                </button>
              </div>
            )}
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl wyndham-gradient flex items-center justify-center">
                <Sparkles className="w-4 h-4 text-white" />
              </div>
              <input
                value={question}
                onChange={e => setQuestion(e.target.value)}
                placeholder={
                  turns.length ? `Ask ${current?.agent_name || 'Genie'} a follow-up, or check fields and press Go…` : `Ask ${current?.agent_name || 'Genie'} a question…`
                }
                className="flex-1 text-sm outline-none placeholder:text-text-tertiary"
              />
              {turns.length > 0 && (
                <button
                  type="button"
                  onClick={() => genie.reset(model)}
                  className="text-xs px-3 py-2 rounded-xl text-text-secondary hover:bg-gray-100 flex items-center gap-1.5"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  New analysis
                </button>
              )}
              {queued.length > 0 ? (
                <button
                  type="submit"
                  disabled={busy}
                  title={busy ? 'Genie is still answering' : 'Ask Genie for every queued field in one query'}
                  className="h-9 px-4 rounded-xl bg-wyndham-blue text-white text-sm font-medium flex items-center gap-1.5 disabled:opacity-50"
                >
                  <Play className="w-3.5 h-3.5" />
                  Go ({queued.length})
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={busy || !question.trim()}
                  className="w-9 h-9 rounded-xl bg-wyndham-blue text-white flex items-center justify-center disabled:opacity-50"
                >
                  <ArrowUp className="w-4 h-4" />
                </button>
              )}
            </div>
          </form>
        </div>
      </div>

      {/* Pivot */}
      <aside className="col-span-3">
        <PivotPanel
          turn={activeTurn}
          fields={fields.flatMap(g => g.fields)}
          busy={busy}
          queued={queued}
          onQueueField={queueField}
          onUnqueueField={unqueueField}
          onGo={go}
          placements={placements}
          onPlacementsApplied={() => setPlacements(s => ({ ...s, [model]: [] }))}
          onExport={pivot => (activeTurn ? downloadXlsx(activeTurn, current?.agent_name || 'Genie', dataAsOf, pivot, current?.metric_view) : Promise.resolve())}
        />
      </aside>

    </div>
  );
}
