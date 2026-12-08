/** Past conversations across every agent, newest first, read from Genie as the viewer. Shared by the drawer and the welcome page. */
import { useCallback, useState } from 'react';
import { apiClient, ConversationSummary, Model, ModelKey } from './api';

/** One agent's conversations loaded so far. */
interface Page {
  items: ConversationSummary[];
  next: string | null;
  error?: string;
}

export interface ConversationRow extends ConversationSummary {
  model: Model;
}

/** "just now", "12 min ago", "3 h ago", "Yesterday", then "Nov 30". */
export function when(ms: number): string {
  const mins = Math.round((Date.now() - ms) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 24 * 60) return `${Math.round(mins / 60)} h ago`;
  if (mins < 48 * 60) return 'Yesterday';
  const d = new Date(ms);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) });
}

/** "NT Performance (daily)" -> "NT Performance" for row tags. */
export const shortLabel = (m?: Model) => (m?.label || '').replace(/\s*\(.*\)\s*$/, '');

export function useConversationList(models: Model[]) {
  const [pages, setPages] = useState<Record<ModelKey, Page>>({});
  const [loading, setLoading] = useState(0);

  const fetchPage = useCallback((key: ModelKey, token: string | null) => {
    setLoading(n => n + 1);
    apiClient
      .listConversations(key, token)
      .then(r => setPages(s => ({ ...s, [key]: { items: [...(token ? s[key]?.items || [] : []), ...r.conversations], next: r.next_page_token } })))
      .catch(e => setPages(s => ({ ...s, [key]: { items: s[key]?.items || [], next: s[key]?.next || null, error: e instanceof Error ? e.message : String(e) } })))
      .finally(() => setLoading(n => n - 1));
  }, []);

  /** Reload every agent's first page (picks up conversations started since). */
  const refresh = useCallback(() => {
    setPages({});
    models.forEach(m => fetchPage(m.key, null));
  }, [models, fetchPage]);

  // Merge newest first. An agent with more pages may still hold items newer than another agent's tail, so show
  // only down to the newest such cutoff; loadMore pulls the next page of each agent that has one.
  const more = models.filter(m => pages[m.key]?.next && pages[m.key].items.length);
  const cutoff = Math.max(0, ...more.map(m => Math.min(...pages[m.key].items.map(c => c.created))));
  const rows: ConversationRow[] = models
    .flatMap(m => (pages[m.key]?.items || []).map(c => ({ ...c, model: m })))
    .filter(c => c.created >= cutoff)
    .sort((a, b) => b.created - a.created);

  return {
    rows,
    loading: loading > 0,
    failed: models.filter(m => pages[m.key]?.error).map(m => ({ model: m, error: pages[m.key].error! })),
    hasMore: more.length > 0,
    loadMore: () => more.forEach(m => fetchPage(m.key, pages[m.key].next)),
    retry: (key: ModelKey) => fetchPage(key, null),
    refresh,
  };
}
