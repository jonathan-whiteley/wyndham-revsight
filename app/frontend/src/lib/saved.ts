/** Saved (pinned) conversations, kept in this browser. Genie has no pin API, and this needs no grants or OAuth scopes. */
import { useSyncExternalStore } from 'react';
import { ModelKey } from './api';

export interface SavedConversation {
  conversation_id: string;
  model: ModelKey;
  /** The thread's first question. */
  title: string;
  /** Epoch ms. */
  savedAt: number;
}

const KEY = 'revsight-saved';
const listeners = new Set<() => void>();
let snapshot: SavedConversation[] = read();

function read(): SavedConversation[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function write(next: SavedConversation[]) {
  snapshot = next;
  localStorage.setItem(KEY, JSON.stringify(next));
  listeners.forEach(l => l());
}

// Another tab saved or removed one.
window.addEventListener('storage', e => {
  if (e.key === KEY) {
    snapshot = read();
    listeners.forEach(l => l());
  }
});

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function useSaved() {
  const saved = useSyncExternalStore(subscribe, () => snapshot);
  const isSaved = (id?: string) => !!id && saved.some(s => s.conversation_id === id);
  const remove = (id: string) => write(snapshot.filter(s => s.conversation_id !== id));
  const toggle = (c: Omit<SavedConversation, 'savedAt'>) =>
    isSaved(c.conversation_id) ? remove(c.conversation_id) : write([{ ...c, savedAt: Date.now() }, ...snapshot]);
  return { saved, isSaved, toggle, remove };
}
