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
  /** Set when a past conversation is reopened, so the page can drop queued fields from the thread it replaced. */
  restoredAt?: number;
}

// Genie API guidance: poll every 1-5 s with backoff, stop after 10 minutes, retry transient failures.
const POLL_FIRST_MS = 1000;
const POLL_MAX_MS = 5000;
const POLL_GROWTH = 1.3;
const TIMEOUT_MS = 600_000;
const MAX_POLL_ERRORS = 4;
const TERMINAL = ['COMPLETED', 'FAILED', 'CANCELLED', 'QUERY_RESULT_EXPIRED'];
// Right after a re-run Genie may not have attached the new result yet, so "expired" isn't final for a few seconds.
const RERUN_GRACE_MS = 15_000;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const failedStatus = (s: string) => s === 'FAILED' || s === 'CANCELLED';
/** Genie's own "result expired" status reads as a finished answer whose table needs a re-run. */
const asExpired = (m: GenieMessage): GenieMessage => (m.status === 'QUERY_RESULT_EXPIRED' ? { ...m, expired: true } : m);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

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

  /** Stop a table load and show why on the card. */
  const failRows = useCallback((key: ThreadKey, id: string, error: string) => {
    setThreads(prev => ({
      ...prev,
      [key]: {
        ...prev[key],
        turns: (prev[key]?.turns || []).map(t => (t.id === id ? { ...t, loadingRows: false, result: t.result && { ...t.result, error } } : t)),
      },
    }));
  }, []);

  /** Poll one message until Genie finishes it: a question asked here, or one reopened while still running. */
  const follow = useCallback(
    async (key: ThreadKey, turnId: string, model: ModelKey, conversationId: string, messageId: string, startedAt: number) => {
      let tableShown = false;
      let delay = POLL_FIRST_MS;
      let errors = 0;
      try {
        while (Date.now() - startedAt < TIMEOUT_MS) {
          await sleep(delay);
          delay = Math.min(POLL_MAX_MS, delay * POLL_GROWTH);
          let m;
          try {
            m = await apiClient.getGenieMessage(model, conversationId, messageId);
            errors = 0;
          } catch (e) {
            if (++errors > MAX_POLL_ERRORS) throw e;
            continue; // transient: back off and poll again
          }
          if (m.partial && m.columns.length && !tableShown) {
            tableShown = true;
            update(key, turnId, { result: m, tableMs: Date.now() - startedAt });
          }
          if (TERMINAL.includes(m.status)) {
            const failed = failedStatus(m.status);
            update(key, turnId, {
              status: failed ? 'error' : 'done',
              result: asExpired(m),
              elapsedMs: Date.now() - startedAt,
              error: failed ? m.error || `Genie returned ${m.status}` : undefined,
            });
            return;
          }
        }
        update(key, turnId, { status: 'error', error: 'Genie did not answer within 10 minutes', elapsedMs: Date.now() - startedAt });
      } catch (e) {
        update(key, turnId, { status: 'error', error: message(e), elapsedMs: Date.now() - startedAt });
      }
    },
    [update],
  );

  const ask = useCallback(
    async (key: ThreadKey, model: ModelKey, question: string) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const startedAt = Date.now();
      setThreads(prev => ({ ...prev, [key]: { ...prev[key], turns: [...(prev[key]?.turns || []), { id, question, model, status: 'pending', startedAt }] } }));
      try {
        const { conversation_id, message_id } = await apiClient.askGenie(model, question, ref.current[key]?.conversationId);
        // A past conversation may have been reopened meanwhile; only the thread that still holds this turn takes its id.
        setThreads(prev =>
          prev[key]?.turns.some(t => t.id === id) ? { ...prev, [key]: { ...prev[key], conversationId: conversation_id } } : prev,
        );
        update(key, id, { conversationId: conversation_id, messageId: message_id });
        await follow(key, id, model, conversation_id, message_id, startedAt);
      } catch (e) {
        update(key, id, { status: 'error', error: message(e), elapsedMs: Date.now() - startedAt });
      }
    },
    [update, follow],
  );

  const reset = useCallback((key: ThreadKey) => {
    setThreads(prev => ({ ...prev, [key]: { turns: [] } }));
  }, []);

  /** Poll a re-run until its rows land. */
  const pollRows = useCallback(
    async (key: ThreadKey, model: ModelKey, conversationId: string, id: string) => {
      const started = Date.now();
      let delay = POLL_FIRST_MS;
      let errors = 0;
      while (Date.now() - started < TIMEOUT_MS) {
        await sleep(delay);
        delay = Math.min(POLL_MAX_MS, delay * POLL_GROWTH);
        let m;
        try {
          m = await apiClient.getGenieMessage(model, conversationId, id);
          errors = 0;
        } catch (e) {
          if (++errors > MAX_POLL_ERRORS) return failRows(key, id, `The re-run failed: ${message(e)}`);
          continue;
        }
        if (m.columns.length) return update(key, id, { result: m, loadingRows: false });
        if (m.expired && Date.now() - started > RERUN_GRACE_MS) {
          return update(key, id, { loadingRows: false, result: { ...m, error: 'The re-run returned no results. Try again.' } });
        }
      }
      failRows(key, id, 'The re-run did not finish within 10 minutes.');
    },
    [update, failRows],
  );

  /** Re-run an answer's SQL whose stored rows expired, then fetch the fresh table. */
  const rerun = useCallback(
    async (key: ThreadKey, turn: Turn) => {
      if (!turn.conversationId || !turn.messageId) return;
      update(key, turn.id, { loadingRows: true, result: turn.result && { ...turn.result, error: null } });
      try {
        await apiClient.rerunQuery(turn.model, turn.conversationId, turn.messageId);
      } catch (e) {
        return failRows(key, turn.id, `The re-run failed: ${message(e)}`);
      }
      await pollRows(key, turn.model, turn.conversationId, turn.messageId);
    },
    [update, failRows, pollRows],
  );

  /**
   * Reopen a past conversation as this model's live thread: questions, text and SQL at once, then each table.
   * Follow-ups continue the same Genie conversation. A message still running is followed to its answer, and the
   * latest table re-runs by itself if it expired, so the pivot has data.
   */
  const restore = useCallback(
    async (key: ThreadKey, model: ModelKey, conversationId: string) => {
      const { turns: stored } = await apiClient.getConversation(model, conversationId);
      const turns: Turn[] = stored.map(t => {
        const s = t.result.status;
        const failed = failedStatus(s);
        const running = !TERMINAL.includes(s);
        return {
          id: t.message_id,
          question: t.question,
          model,
          status: running ? 'pending' : failed ? 'error' : 'done',
          startedAt: t.created,
          result: asExpired(t.result),
          error: failed ? t.result.error || `Genie returned ${s}` : undefined,
          conversationId,
          messageId: t.message_id,
          loadingRows: s === 'COMPLETED' && !!t.result.has_query,
        };
      });
      setThreads(prev => ({ ...prev, [key]: { turns, conversationId, restoredAt: Date.now() } }));
      // Resolve now (the thread is on screen); answers and tables fill in as they arrive.
      for (const t of turns) if (t.status === 'pending') void follow(key, t.id, model, conversationId, t.id, t.startedAt);
      const tables = turns.filter(t => t.status === 'done' && t.result?.has_query);
      const latest = tables[tables.length - 1];
      void Promise.all(
        tables.map(async t => {
          if (t.result?.expired) return t === latest ? rerun(key, t) : undefined;
          try {
            const m = await apiClient.getGenieMessage(model, conversationId, t.id);
            if (m.expired && t === latest) return rerun(key, { ...t, result: m });
            update(key, t.id, { result: m, loadingRows: false });
          } catch (e) {
            failRows(key, t.id, `Couldn't load this table: ${message(e)}`);
          }
        }),
      );
    },
    [update, follow, rerun, failRows],
  );

  return { threads, ask, reset, restore, rerun };
}

export type GenieThreads = ReturnType<typeof useGenieThreads>;
