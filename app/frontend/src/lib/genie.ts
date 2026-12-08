/** Conversation store: one Genie thread per data model (agent), kept across tab switches. */
import { useCallback, useRef, useState } from 'react';
import { apiClient, GenieMessage, ModelKey } from './api';

export type ThreadKey = ModelKey;

export interface Turn {
  id: string;
  question: string;
  model: ModelKey;
  status: 'pending' | 'done' | 'error';
  startedAt: number;
  elapsedMs?: number;
  /** When the table arrived (Genie keeps writing its summary after the SQL finishes). */
  tableMs?: number;
  result?: GenieMessage;
  error?: string;
  /** Genie ids for this answer, needed to send feedback on it. */
  conversationId?: string;
  messageId?: string;
  /** Reopened from history: its table is being fetched or re-run. */
  loadingRows?: boolean;
}

interface ThreadState {
  turns: Turn[];
  conversationId?: string;
}

// Genie API guidance: poll every 1-5 s with backoff, stop after 10 minutes, retry transient failures.
const POLL_FIRST_MS = 1000;
const POLL_MAX_MS = 5000;
const POLL_GROWTH = 1.3;
const TIMEOUT_MS = 600_000;
const MAX_POLL_ERRORS = 4;

export function useGenieThreads() {
  const [threads, setThreads] = useState<Record<ThreadKey, ThreadState>>({});
  const ref = useRef(threads);
  ref.current = threads;

  const update = useCallback((key: ThreadKey, id: string, patch: Partial<Turn>) => {
    setThreads(prev => ({
      ...prev,
      [key]: { ...prev[key], turns: (prev[key]?.turns || []).map(t => (t.id === id ? { ...t, ...patch } : t)) },
    }));
  }, []);

  const ask = useCallback(
    async (key: ThreadKey, model: ModelKey, question: string) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const startedAt = Date.now();
      setThreads(prev => ({ ...prev, [key]: { ...prev[key], turns: [...(prev[key]?.turns || []), { id, question, model, status: 'pending', startedAt }] } }));
      try {
        const { conversation_id, message_id } = await apiClient.askGenie(model, question, ref.current[key]?.conversationId);
        setThreads(prev => ({ ...prev, [key]: { ...prev[key], conversationId: conversation_id } }));
        update(key, id, { conversationId: conversation_id, messageId: message_id });
        let tableShown = false;
        let delay = POLL_FIRST_MS;
        let errors = 0;
        while (Date.now() - startedAt < TIMEOUT_MS) {
          await new Promise(r => setTimeout(r, delay));
          delay = Math.min(POLL_MAX_MS, delay * POLL_GROWTH);
          let m;
          try {
            m = await apiClient.getGenieMessage(model, conversation_id, message_id);
            errors = 0;
          } catch (e) {
            if (++errors > MAX_POLL_ERRORS) throw e;
            continue; // transient: back off and poll again
          }
          if (m.partial && m.columns.length && !tableShown) {
            tableShown = true;
            update(key, id, { result: m, tableMs: Date.now() - startedAt });
          }
          if (['COMPLETED', 'FAILED', 'CANCELLED', 'QUERY_RESULT_EXPIRED'].includes(m.status)) {
            const failed = m.status !== 'COMPLETED';
            update(key, id, {
              status: failed ? 'error' : 'done',
              result: m,
              elapsedMs: Date.now() - startedAt,
              error: failed ? m.error || `Genie returned ${m.status}` : undefined,
            });
            return;
          }
        }
        update(key, id, { status: 'error', error: 'Genie did not answer within 10 minutes', elapsedMs: Date.now() - startedAt });
      } catch (e) {
        update(key, id, { status: 'error', error: e instanceof Error ? e.message : String(e), elapsedMs: Date.now() - startedAt });
      }
    },
    [update],
  );

  const reset = useCallback((key: ThreadKey) => {
    setThreads(prev => ({ ...prev, [key]: { turns: [] } }));
  }, []);

  /** Poll a re-run until its rows land (or Genie says the result is gone again). */
  const pollRows = useCallback(
    async (key: ThreadKey, model: ModelKey, conversationId: string, id: string) => {
      const started = Date.now();
      let delay = POLL_FIRST_MS;
      while (Date.now() - started < TIMEOUT_MS) {
        await new Promise(r => setTimeout(r, delay));
        delay = Math.min(POLL_MAX_MS, delay * POLL_GROWTH);
        try {
          const m = await apiClient.getGenieMessage(model, conversationId, id);
          if (m.columns.length || m.expired) return update(key, id, { result: m, loadingRows: false });
        } catch {
          /* transient: keep polling */
        }
      }
      update(key, id, { loadingRows: false });
    },
    [update],
  );

  /** Re-run an answer's SQL whose stored rows expired, then fetch the fresh table. */
  const rerun = useCallback(
    async (key: ThreadKey, turn: Turn) => {
      if (!turn.conversationId || !turn.messageId) return;
      update(key, turn.id, { loadingRows: true, result: turn.result });
      try {
        await apiClient.rerunQuery(turn.model, turn.conversationId, turn.messageId);
        await pollRows(key, turn.model, turn.conversationId, turn.messageId);
      } catch (e) {
        update(key, turn.id, { loadingRows: false, result: turn.result && { ...turn.result, error: e instanceof Error ? e.message : String(e) } });
      }
    },
    [update, pollRows],
  );

  /**
   * Reopen a past conversation as this model's live thread: questions, text and SQL at once, then each table.
   * Follow-ups continue the same Genie conversation. The latest table re-runs by itself if it expired, so the pivot has data.
   */
  const restore = useCallback(
    async (key: ThreadKey, model: ModelKey, conversationId: string) => {
      const { turns: stored } = await apiClient.getConversation(model, conversationId);
      const turns: Turn[] = stored.map(t => ({
        id: t.message_id,
        question: t.question,
        model,
        status: t.result.status === 'COMPLETED' ? 'done' : 'error',
        startedAt: t.created,
        result: t.result,
        error: t.result.status === 'COMPLETED' ? undefined : t.result.error || `Genie returned ${t.result.status}`,
        conversationId,
        messageId: t.message_id,
        loadingRows: t.result.status === 'COMPLETED' && !!t.result.has_query,
      }));
      setThreads(prev => ({ ...prev, [key]: { turns, conversationId } }));
      // Resolve now (the thread is on screen); tables fill in as they arrive.
      const withTables = turns.filter(t => t.loadingRows);
      const latest = withTables[withTables.length - 1];
      void Promise.all(
        withTables.map(async t => {
          try {
            const m = await apiClient.getGenieMessage(model, conversationId, t.id);
            if (m.expired && t === latest) return rerun(key, { ...t, result: m });
            update(key, t.id, { result: m, loadingRows: false });
          } catch {
            update(key, t.id, { loadingRows: false });
          }
        }),
      );
    },
    [update, rerun],
  );

  return { threads, ask, reset, restore, rerun };
}

export type GenieThreads = ReturnType<typeof useGenieThreads>;
