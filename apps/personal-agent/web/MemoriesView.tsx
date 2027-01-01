import { useEffect, useState, type FormEvent } from 'react';
import { message, type Writer } from './api';
import { askDelete, cancelDelete, confirmDelete, idleConfirmation, type DeleteConfirmation } from './deleteConfirm';
import { date } from './format';
import { applyPage, emptyView, loadPage, startView, type MemoryView } from './memories';

export function MemoriesView({ write }: { write: Writer }) {
  const [query, setQuery] = useState('');
  const [view, setView] = useState<MemoryView>(emptyView);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [problem, setProblem] = useState('');
  const [confirm, setConfirm] = useState<DeleteConfirmation>(idleConfirmation);
  const [deleting, setDeleting] = useState<string | null>(null);
  const searched = view.term;

  useEffect(() => { void load(emptyView, null); }, []);

  async function load(base: MemoryView, cursor: string | null) {
    setBusy(true);
    setProblem('');
    try {
      const loaded = await loadPage(base, cursor);
      setView((previous) => applyPage(previous, loaded));
      setLoaded(true);
    } catch (error) { setProblem(message(error)); }
    finally { setBusy(false); }
  }

  function open(term: string) {
    const next = startView(term);
    setView(next);
    setLoaded(false);
    void load(next, null);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    open(query.trim());
  }

  async function remove() {
    const pending = confirm.pending;
    setConfirm(idleConfirmation);
    if (!pending) return;
    setDeleting(pending);
    setProblem('');
    try {
      await confirmDelete(write, { pending }, (id) =>
        setView((previous) => ({ ...previous, items: previous.items.filter((item) => item.id !== id) })));
    } catch (error) { setProblem(message(error)); }
    finally { setDeleting(null); }
  }

  return <section aria-label="Memories">
    <h1 className="mb-5">Memories</h1>
    <form onSubmit={submit} className="mb-3 flex flex-wrap items-center gap-3">
      <label htmlFor="memory-query" className="font-semibold">Search</label>
      <input id="memory-query" type="search" value={query} onChange={(event) => setQuery(event.target.value)}
        placeholder="Search your memories" className="block min-w-48 flex-1 rounded-lg border border-line p-3" />
      <button className="primary" disabled={!query.trim() || busy}>Search</button>
      {searched && <button type="button" onClick={() => open('')}>Clear search</button>}
    </form>
    {searched && <p className="mb-3 text-sm text-muted">Results for “{searched}”.</p>}
    {busy && !loaded && <p role="status">Loading memories…</p>}
    {loaded && view.items.length === 0 && <p className="py-6 text-muted">{searched ? 'No memories match the search.' : 'No memories yet.'}</p>}
    <ul className="space-y-3">
      {view.items.map((memory) => (
        <li key={memory.id} className="space-y-2 rounded-xl border border-line p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-semibold text-muted">{memory.collection} · saved {date(memory.createdAt)} · expires {date(memory.expiresAt)}</p>
            {confirm.pending === memory.id
              ? <div className="flex flex-wrap gap-2">
                  <button className="primary" disabled={deleting === memory.id} onClick={remove}>
                    {deleting === memory.id ? 'Deleting…' : 'Confirm delete'}
                  </button>
                  <button disabled={deleting === memory.id} onClick={() => setConfirm(cancelDelete())}>Cancel</button>
                </div>
              : <button onClick={() => setConfirm(askDelete(memory.id))}>Delete</button>}
          </div>
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{memory.text}</p>
        </li>
      ))}
    </ul>
    {problem && <p role="alert" className="my-3">{problem}</p>}
    {(view.cursor || problem) && <button disabled={busy} onClick={() => load(view, view.cursor)}>
      {problem ? 'Retry loading memories' : 'Load older memories'}
    </button>}
  </section>;
}
