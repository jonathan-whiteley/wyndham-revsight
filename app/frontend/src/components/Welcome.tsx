import { ReactNode, useEffect, useState } from 'react';
import { Loader2, MessageSquareText, Sparkles, Star, X } from 'lucide-react';
import { Model, ModelKey } from '../lib/api';
import { shortLabel, useConversationList, when } from '../lib/history';
import { useSaved } from '../lib/saved';

interface Props {
  models: Model[];
  samples: string[];
  onAsk: (q: string) => void;
  /** The composer (with the queued-fields tray), shown under the heading. */
  composer: ReactNode;
  onOpen: (model: ModelKey, conversationId: string) => Promise<void>;
  onViewAll: () => void;
}

const RECENT = 5;

/** Empty-thread home: ask box, a few starters, recent conversations from Genie and favorites kept in this browser. */
export default function Welcome({ models, samples, onAsk, composer, onOpen, onViewAll }: Props) {
  const list = useConversationList(models);
  const { saved, remove } = useSaved();
  const [opening, setOpening] = useState<{ id: string; error?: string } | null>(null);

  useEffect(() => {
    if (models.length) list.refresh();
  }, [models.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const open = (model: ModelKey, id: string) => {
    if (opening && !opening.error) return;
    setOpening({ id });
    onOpen(model, id)
      .then(() => setOpening(null))
      .catch(e => setOpening({ id, error: e instanceof Error ? e.message : String(e) }));
  };

  const row = (id: string, model: ModelKey, title: string, meta: string, extra?: ReactNode) => (
    <div key={id} className="group flex items-start rounded-xl hover:bg-surface-secondary">
      <button onClick={() => open(model, id)} className="flex-1 min-w-0 text-left px-2.5 py-2 flex items-start gap-2.5">
        {opening?.id === id && !opening.error ? (
          <Loader2 className="w-4 h-4 mt-0.5 shrink-0 animate-spin text-wyndham-blue" />
        ) : (
          <MessageSquareText className="w-4 h-4 mt-0.5 shrink-0 text-text-tertiary" />
        )}
        <span className="min-w-0">
          <span className="block text-sm font-medium text-text-primary truncate">{title || 'Untitled conversation'}</span>
          <span className="block text-[11px] text-text-tertiary mt-0.5">{meta}</span>
          {opening?.id === id && opening.error && <span className="block text-[11px] text-amber-700 mt-1 break-words">Couldn't open it: {opening.error}</span>}
        </span>
      </button>
      {extra}
    </div>
  );
  const label = (key: ModelKey) => (models.length > 1 ? ` · ${shortLabel(models.find(m => m.key === key))}` : '');

  return (
    <div className="max-w-3xl w-full mx-auto pt-10 pb-6">
      <div className="flex flex-col items-center text-center mb-6">
        <div className="w-16 h-16 rounded-2xl wyndham-gradient flex items-center justify-center mb-4 shadow-soft">
          <img src="/genie-mark-white.svg" alt="Genie" className="w-11 h-11" />
        </div>
        <h1 className="text-2xl font-semibold text-text-primary">How can I help you?</h1>
        <p className="text-xs text-text-tertiary mt-1.5">Ask a question in plain English, or pick fields on the left and press Go.</p>
      </div>

      {composer}

      {samples.length > 0 && (
        <div className="mt-4 px-2 flex flex-col">
          {samples.slice(0, 3).map(q => (
            <button key={q} onClick={() => onAsk(q)} className="flex items-center gap-2.5 py-1.5 text-left text-sm text-text-secondary hover:text-wyndham-blue">
              <Sparkles className="w-3.5 h-3.5 shrink-0 text-text-tertiary" />
              {q}
            </button>
          ))}
        </div>
      )}

      <div className="grid grid-cols-2 gap-4 mt-6">
        <section className="bg-white rounded-2xl border border-gray-100 shadow-soft p-3 min-h-[230px] flex flex-col">
          <div className="flex items-center px-2.5 pt-1 pb-2">
            <h2 className="text-xs font-medium text-text-secondary">Recent</h2>
            {list.rows.length > 0 && (
              <button onClick={onViewAll} className="ml-auto text-[11px] text-wyndham-blue hover:underline">
                View all
              </button>
            )}
          </div>
          {list.rows.slice(0, RECENT).map(c => row(c.conversation_id, c.model.key, c.title, `${when(c.created)}${label(c.model.key)}`))}
          {list.loading && !list.rows.length && (
            <p className="flex items-center gap-1.5 px-2.5 py-2 text-xs text-text-tertiary">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              Loading…
            </p>
          )}
          {!list.loading && !list.rows.length && (
            <p className="m-auto text-xs text-text-tertiary">{list.failed.length ? "Couldn't load your conversations." : 'No conversations yet.'}</p>
          )}
        </section>

        <section className="bg-white rounded-2xl border border-gray-100 shadow-soft p-3 min-h-[230px] flex flex-col">
          <div className="px-2.5 pt-1 pb-2">
            <h2 className="text-xs font-medium text-text-secondary">Favorites</h2>
          </div>
          {saved.map(s =>
            row(
              s.conversation_id,
              s.model,
              s.title,
              `Added ${when(s.savedAt)}${label(s.model)}`,
              <button
                onClick={() => remove(s.conversation_id)}
                title="Remove from Favorites"
                aria-label="Remove from Favorites"
                className="p-2 mt-1 mr-1 rounded-lg text-text-tertiary opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-white"
              >
                <X className="w-3.5 h-3.5" />
              </button>,
            ),
          )}
          {!saved.length && (
            <div className="m-auto text-center px-4">
              <Star className="w-5 h-5 mx-auto text-text-tertiary mb-2" />
              <p className="text-sm font-medium text-text-secondary">No favorites yet</p>
              <p className="text-[11px] text-text-tertiary mt-1">Use Favorite on an answer, or the star in past conversations, to keep it here.</p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
