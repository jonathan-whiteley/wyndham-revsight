import { FormEvent, useEffect, useRef, useState } from 'react';
import { ArrowUp, Check, ChevronDown, Loader2, Play, RotateCcw, Sparkles, X } from 'lucide-react';
import { apiClient, Field, FieldGroup, Model, ModelKey } from '../lib/api';
import { GenieThreads } from '../lib/genie';
import { downloadXlsx } from '../lib/export';
import { readCache, writeCache } from '../lib/cache';
import { batchQuestion } from '../lib/batch';
import { useSaved } from '../lib/saved';
import ResultCard from '../components/ResultCard';
import Welcome from '../components/Welcome';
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
  /** Resume a past conversation (welcome page Recent and Favorites). */
  onOpenConversation: (model: ModelKey, conversationId: string) => Promise<void>;
  onViewHistory: () => void;
}

export default function Explorer({
  model,
  models,
  onModelChange,
  genie,
  dataAsOf,
  pending,
  onPendingConsumed,
  onSwitchAndAsk,
  onOpenConversation,
  onViewHistory,
}: Props) {
  const [fields, setFields] = useState<FieldGroup[]>([]);
  const [fieldsState, setFieldsState] = useState<{ loading: boolean; error?: string }>({ loading: true });
  const [question, setQuestion] = useState('');
  const [samples, setSamples] = useState<string[]>([]);
  const [activeTurnId, setActiveTurnId] = useState<Record<ModelKey, string | null>>({});
  const [placementsByModel, setPlacements] = useState<Record<ModelKey, Placement[]>>({});
  // Fields checked in the rail or dropped in the pivot, waiting for Go (one Genie query for all of them).
  const [queuedByModel, setQueued] = useState<Record<ModelKey, Placement[]>>({});
  const bottom = useRef<HTMLDivElement>(null);
  const { isSaved, toggle: toggleSaved } = useSaved();

  const turns = genie.threads[model]?.turns || [];
  const placements = placementsByModel[model] || [];
  const queued = queuedByModel[model] || [];
  const current = models.find(m => m.key === model);
  const other = models.find(m => m.key !== model);
  const busy = turns.some(t => t.status === 'pending');
  const conversationId = genie.threads[model]?.conversationId;
  const saved = isSaved(conversationId);
  // Welcome page: nothing asked yet. The pivot hides until there's an answer or a queued field to show in it.
  const welcome = !turns.length;
  const showPivot = !welcome || queued.length > 0;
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
    if (last && last.status !== 'pending' && !last.loadingRows && !(last.status === 'done' && last.result?.columns.length) && placements.length) {
      setPlacements(s => ({ ...s, [model]: [] }));
    }
  }, [last?.id, last?.status, last?.loadingRows]); // eslint-disable-line react-hooks/exhaustive-deps

  // A past conversation replaced this model's thread: fields queued or placed for the old one no longer apply.
  const restoredAt = genie.threads[model]?.restoredAt;
  useEffect(() => {
    if (!restoredAt) return;
    setQueued(s => ({ ...s, [model]: [] }));
    setPlacements(s => ({ ...s, [model]: [] }));
    setActiveTurnId(s => ({ ...s, [model]: null }));
  }, [restoredAt]); // eslint-disable-line react-hooks/exhaustive-deps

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
    // Every queued field is already in the answer the pivot shows: no query, they're just placed.
    const shown = activeTurn?.result?.columns || [];
    const allShown = queued.every(q => matchColumn(shown, q.field.name, q.field.label));
    setPlacements(s => ({ ...s, [model]: queued }));
    setQueue(() => []);
    if (allShown && !text) return;
    // A follow-up's answer replaces the last one, so name every queued field, even ones that answer already had.
    const batch = batchQuestion(
      queued.map(q => q.field),
      turns.length > 0 || !!text,
      { measure: current?.starter_measure, dimension: current?.starter_dimension },
    );
    send([text.replace(/[.\s]+$/, ''), batch].filter(Boolean).join('. '));
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    go();
  };

  const composer = (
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
            turns.length ? 'Ask a follow-up, or check fields and press Go…' : 'Ask a question…'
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
  );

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

          {current?.error && (
            <p className="text-[11px] text-amber-700 mb-4">You can't open {current.agent_name} yet. Ask its owner for CAN VIEW or CAN RUN.</p>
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
        </div>
      </aside>

      {/* Thread (or the welcome page before the first question) */}
      <div className={`${showPivot ? 'col-span-7' : 'col-span-10'} flex flex-col gap-4 min-h-[calc(100vh-7rem)]`}>
        {welcome && (
          <Welcome
            models={models}
            samples={samples}
            onAsk={send}
            composer={composer}
            onOpen={onOpenConversation}
            onViewAll={onViewHistory}
          />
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
              // Favorite marks the whole conversation; it sits on the newest answer.
              favorite={
                i === turns.length - 1 && conversationId
                  ? { on: saved, toggle: () => toggleSaved({ conversation_id: conversationId, model, title: turns[0].question }) }
                  : undefined
              }
            />
          </div>
        ))}
        <div ref={bottom} />
        {turns.length > 0 && (
          // Composer: sticky at the bottom of the thread column, so it never covers the side panels
          <div className="sticky bottom-0 z-40 mt-auto pt-3 pb-4 bg-gradient-to-t from-surface-secondary via-surface-secondary">{composer}</div>
        )}
      </div>

      {/* Pivot */}
      <aside className={`col-span-3 ${showPivot ? '' : 'hidden'}`}>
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
