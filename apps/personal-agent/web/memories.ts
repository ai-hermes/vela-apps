import { listMemories, searchMemories, type Memory, type MemoryPage } from './api.ts';

// One query's view of the user's memory: the search term ('' = full list),
// the accumulated rows and the next-page cursor. Term, rows and cursor always
// travel together, and switching the query starts from that query's own first
// page — so a failed first page can never retry with another view's cursor
// and mix list rows with search hits.
export type MemoryView = { term: string; items: Memory[]; cursor: string | null };

export const emptyView: MemoryView = { term: '', items: [], cursor: null };

export const startView = (term: string): MemoryView => ({ term, items: [], cursor: null });

const fetchPage = (term: string, cursor: string | null): Promise<MemoryPage> =>
  term ? searchMemories(term, cursor) : listMemories(cursor);

// Fetch one page for `view` at `cursor` (null = its first page). A page after
// the first appends to the view's rows; a first page replaces them.
export async function loadView(view: MemoryView, cursor: string | null): Promise<MemoryView> {
  const page = await fetchPage(view.term, cursor);
  return {
    term: view.term,
    items: cursor ? [...view.items, ...page.memories] : page.memories,
    cursor: page.nextCursor,
  };
}
