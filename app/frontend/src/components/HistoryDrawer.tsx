import { useEffect, useState } from 'react';
import { History, Loader2, MessageSquareText, RotateCcw, Star, X } from 'lucide-react';
import { Model, ModelKey } from '../lib/api';
import { shortLabel, useConversationList, when } from '../lib/history';
import { useSaved } from '../lib/saved';

interface Props {
  open: boolean;
  onClose: () => void;
  models: Model[];
  /** Each model's live Genie conversation, marked in the list. */
  currentConversation: Record<ModelKey, string | undefined>;
  /** Resolves once the conversation is on screen; the drawer then closes. */
  onOpen: (model: ModelKey, conversationId: string) => Promise<void>;
}

/** Every past conversation across agents, newest first (from Genie, the viewer's own). Opening one resumes it. */
export default function HistoryDrawer({ open, onClose, models, currentConversation, onOpen }: Props) {
  const list = useConversationList(models);
  const { isSaved, toggle } = useSaved();
  const [opening, setOpening] = useState<{ id: string; error?: string } | null>(null);

  // Each open refreshes the list.
  useEffect(() => {
    if (!open) return;
    setOpening(null);
    list.refresh();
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

        <div className="flex-1 overflow-y-auto px-3 py-3">
          {list.rows.map(c => {
            const current = currentConversation[c.model.key] === c.conversation_id;
            const busy = opening?.id === c.conversation_id && !opening.error;
            const saved = isSaved(c.conversation_id);
            return (
              <div key={c.conversation_id} className={`group flex items-start rounded-xl ${current ? 'bg-wyndham-blue/5' : 'hover:bg-surface-secondary'}`}>
                <button onClick={() => openOne(c.model.key, c.conversation_id)} className="flex-1 min-w-0 text-left px-3 py-2.5 flex items-start gap-2.5">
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
                <button
                  onClick={() => toggle({ conversation_id: c.conversation_id, model: c.model.key, title: c.title })}
                  title={saved ? 'Remove from Favorites' : 'Add to Favorites'}
                  aria-label={saved ? 'Remove from Favorites' : 'Add to Favorites'}
                  className={`p-2 mt-1.5 mr-1 rounded-lg hover:bg-white ${saved ? 'text-amber-500' : 'text-text-tertiary opacity-0 group-hover:opacity-100 focus:opacity-100'}`}
                >
                  <Star className="w-3.5 h-3.5" fill={saved ? 'currentColor' : 'none'} />
                </button>
              </div>
            );
          })}

          {list.loading && (
            <p className="flex items-center gap-1.5 px-3 py-3 text-xs text-text-tertiary">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              Loading conversations…
            </p>
          )}
          {!list.loading &&
            list.failed.map(f => (
              <div key={f.model.key} className="px-3 py-2 text-xs text-amber-700">
                Couldn't load {shortLabel(f.model)} conversations: {f.error}
                <button onClick={() => list.retry(f.model.key)} className="ml-2 inline-flex items-center gap-1 text-wyndham-blue">
                  <RotateCcw className="w-3 h-3" />
                  Retry
                </button>
              </div>
            ))}
          {!list.loading && !list.rows.length && !list.failed.length && <p className="px-3 py-3 text-xs text-text-tertiary">No conversations yet.</p>}
          {!list.loading && list.hasMore && (
            <button onClick={list.loadMore} className="w-full mt-1 py-2 text-xs text-wyndham-blue rounded-xl hover:bg-surface-secondary">
              Load more
            </button>
          )}
        </div>
      </aside>
    </div>
  );
}
