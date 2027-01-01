import { listMemories, searchMemories, type Memory, type MemoryPage } from './api.ts';

// One query's view of the user's memory: the search term ('' = full list),
// the accumulated rows and the next-page cursor. Term, rows and cursor always
// travel together, and switching the query starts from that query's own first
// page — so a failed first page can never retry with another view's cursor
// and mix list rows with search hits.
export type MemoryView = { term: string; items: Memory[]; cursor: string | null };

// A loaded page plus the request context it came from, so it can be merged
// into whatever the view is by the time the response arrives.
export type LoadedPage = { base: MemoryView; cursor: string | null; page: MemoryPage };

export const emptyView: MemoryView = { term: '', items: [], cursor: null };

export const startView = (term: string): MemoryView => ({ term, items: [], cursor: null });

const fetchPage = (term: string, cursor: string | null): Promise<MemoryPage> =>
  term ? searchMemories(term, cursor) : listMemories(cursor);

// Fetch one page for `base` at `cursor` (null = its first page).
export async function loadPage(base: MemoryView, cursor: string | null): Promise<LoadedPage> {
  return { base, cursor, page: await fetchPage(base.term, cursor) };
}

// Merge a loaded page into the latest view. A first page replaces the rows; a
// later page appends to the current rows rather than to the snapshot captured
// when the request started, so a memory deleted while the request was in
// flight stays deleted. A page from a superseded query is ignored.
export function applyPage(prev: MemoryView, { base, cursor, page }: LoadedPage): MemoryView {
  if (prev.term !== base.term) return prev;
  return { term: prev.term, items: cursor ? [...prev.items, ...page.memories] : page.memories, cursor: page.nextCursor };
}
