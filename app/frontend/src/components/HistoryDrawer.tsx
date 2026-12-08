import { useEffect, useState } from 'react';
import { History, Loader2, MessageSquareText, RotateCcw, X } from 'lucide-react';
import { apiClient, ConversationSummary, Model, ModelKey } from '../lib/api';

interface Props {
  open: boolean;
  onClose: () => void;
  models: Model[];
  /** Each model's live Genie conversation, marked in the list. */
  currentConversation: Record<ModelKey, string | undefined>;
  /** Resolves once the conversation is on screen; the drawer then closes. */
  onOpen: (model: ModelKey, conversationId: string) => Promise<void>;
}

/** One agent's conversations loaded so far. */
interface Page {
  items: ConversationSummary[];
  next: string | null;
  error?: string;
}

/** "just now", "12 min ago", "3 h ago", "Yesterday", then "Nov 30". */
function when(ms: number): string {
  const mins = Math.round((Date.now() - ms) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 24 * 60) return `${Math.round(mins / 60)} h ago`;
  if (mins < 48 * 60) return 'Yesterday';
  const d = new Date(ms);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) });
}

/** "NT Performance (daily)" -> "NT Performance" for the row tag. */
const shortLabel = (m?: Model) => (m?.label || '').replace(/\s*\(.*\)\s*$/, '');

/**
 * Past conversations across every agent, newest first, read from Genie (each viewer sees only their own).
 * Opening one switches to its data model and resumes it.
 */
export default function HistoryDrawer({ open, onClose, models, currentConversation, onOpen }: Props) {
  const [pages, setPages] = useState<Record<ModelKey, Page>>({});
  const [loading, setLoading] = useState(0);
  const [opening, setOpening] = useState<{ id: string; error?: string } | null>(null);

  const fetchPage = (key: ModelKey, token: string | null) => {
    setLoading(n => n + 1);
    apiClient
      .listConversations(key, token)
      .then(r =>
        setPages(s => ({ ...s, [key]: { items: [...(token ? s[key]?.items || [] : []), ...r.conversations], next: r.next_page_token } })),
      )
      .catch(e => setPages(s => ({ ...s, [key]: { items: s[key]?.items || [], next: s[key]?.next || null, error: e instanceof Error ? e.message : String(e) } })))
      .finally(() => setLoading(n => n - 1));
  };

  // Each open refreshes every agent's first page (new conversations since last time).
  useEffect(() => {
    if (!open) return;
    setOpening(null);
    setPages({});
    models.forEach(m => fetchPage(m.key, null));
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const openOne = (key: ModelKey, id: string) => {
    if (opening && !opening.error) return;
    setOpening({ id });
    onOpen(key, id)
      .then(() => {
        setOpening(null);
        onClose();
      })
      // The thread on screen stays as it was.
      .catch(e => setOpening({ id, error: e instanceof Error ? e.message : String(e) }));
  };

  // Merge newest first. An agent with more pages hides nothing newer than its oldest loaded item, so
  // show only down to the newest such cutoff; "Load more" pulls the next page of each agent that has one.
  const more = models.filter(m => pages[m.key]?.next && pages[m.key].items.length);
  const cutoff = Math.max(0, ...more.map(m => Math.min(...pages[m.key].items.map(c => c.created))));
  const rows = models
    .flatMap(m => (pages[m.key]?.items || []).map(c => ({ ...c, model: m })))
    .filter(c => c.created >= cutoff)
    .sort((a, b) => b.created - a.created);
  const failed = models.filter(m => pages[m.key]?.error);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[60]">
      <div className="absolute inset-0 bg-black/20" onClick={onClose} />
      <aside className="absolute right-0 top-0 h-full w-[380px] max-w-full bg-white shadow-medium flex flex-col">
        <div className="flex items-center gap-2 px-5 h-16 border-b border-gray-100">
          <History className="w-4 h-4 text-wyndham-blue" />
          <h2 className="font-semibold text-sm">Past conversations</h2>
          <button onClick={onClose} aria-label="Close history" className="ml-auto p-1.5 rounded-lg text-text-secondary hover:bg-gray-100">
            <X className="w-4 h-4" />
          </button>
        </div>
        <p className="px-5 pt-3 text-[11px] text-text-tertiary">Your recent conversations with Genie. Open one to pick up where you left off.</p>

        <div className="flex-1 overflow-y-auto px-3 py-3">
          {rows.map(c => {
            const current = currentConversation[c.model.key] === c.conversation_id;
            const busy = opening?.id === c.conversation_id && !opening.error;
            return (
              <button
                key={c.conversation_id}
                onClick={() => openOne(c.model.key, c.conversation_id)}
                className={`w-full text-left px-3 py-2.5 rounded-xl flex items-start gap-2.5 ${current ? 'bg-wyndham-blue/5' : 'hover:bg-surface-secondary'}`}
              >
                {busy ? (
                  <Loader2 className="w-4 h-4 mt-0.5 shrink-0 animate-spin text-wyndham-blue" />
                ) : (
                  <MessageSquareText className={`w-4 h-4 mt-0.5 shrink-0 ${current ? 'text-wyndham-blue' : 'text-text-tertiary'}`} />
                )}
                <span className="min-w-0">
                  <span className="block text-sm text-text-primary line-clamp-2">{c.title || 'Untitled conversation'}</span>
                  <span className="flex items-center gap-1.5 text-[11px] text-text-tertiary mt-0.5">
                    {models.length > 1 && <span className="px-1.5 rounded bg-surface-secondary text-text-secondary">{shortLabel(c.model)}</span>}
                    {when(c.created)}
                    {current && <span className="text-wyndham-blue">· on screen</span>}
                  </span>
                  {opening?.id === c.conversation_id && opening.error && (
                    <span className="block text-[11px] text-amber-700 mt-1 break-words">Couldn't open it: {opening.error}</span>
                  )}
                </span>
              </button>
            );
          })}

          {loading > 0 && (
            <p className="flex items-center gap-1.5 px-3 py-3 text-xs text-text-tertiary">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              Loading conversations…
            </p>
          )}
          {!loading &&
            failed.map(m => (
              <div key={m.key} className="px-3 py-2 text-xs text-amber-700">
                Couldn't load {shortLabel(m)} conversations: {pages[m.key].error}
                <button onClick={() => fetchPage(m.key, null)} className="ml-2 inline-flex items-center gap-1 text-wyndham-blue">
                  <RotateCcw className="w-3 h-3" />
                  Retry
                </button>
              </div>
            ))}
          {!loading && !rows.length && !failed.length && <p className="px-3 py-3 text-xs text-text-tertiary">No conversations yet.</p>}
          {!loading && more.length > 0 && (
            <button
              onClick={() => more.forEach(m => fetchPage(m.key, pages[m.key].next))}
              className="w-full mt-1 py-2 text-xs text-wyndham-blue rounded-xl hover:bg-surface-secondary"
            >
              Load more
            </button>
          )}
        </div>
      </aside>
    </div>
  );
}
