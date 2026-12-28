import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { api, ApiError, message, sessionPath, type AgentRequest, type RequestPage, type Session, type Submission } from './api';
import { RequestCard } from './RequestList';
import './styles.css';

const date = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function Conversation({ session, composer }: { session: Session; composer?: (add: (request: AgentRequest) => void) => ReactNode }) {
  const [items, setItems] = useState<AgentRequest[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [problem, setProblem] = useState('');
  const path = `${sessionPath(session)}/requests`;

  useEffect(() => { void load(null); }, [path]);

  async function load(nextCursor: string | null) {
    setBusy(true);
    setProblem('');
    try {
      const { items: page, nextCursor: next } = await api<RequestPage>(nextCursor
        ? `${path}?${new URLSearchParams({ cursor: nextCursor })}` : path);
      setItems((previous) => [...previous, ...page.filter((row) => !previous.some(({ id }) => id === row.id))]);
      setCursor(next);
      setLoaded(true);
    } catch (error) { setProblem(message(error)); }
    finally { setBusy(false); }
  }

  return <>
    {composer?.((request) => setItems((previous) => [request, ...previous.filter(({ id }) => id !== request.id)]))}
    <section aria-label="Requests" className="mt-6">
      {busy && !loaded && <p role="status">Loading requests…</p>}
      {loaded && items.length === 0 && <p className="py-6 text-muted">{session.retiredAt ? 'No requests in this session.' : 'Send a prompt to start the conversation.'}</p>}
      {items.map((request) => <RequestCard key={request.id} initial={request} />)}
      {problem && <p role="alert" className="my-3">{problem}</p>}
      {(cursor || problem) && <button disabled={busy} onClick={() => load(cursor)}>{problem ? 'Retry loading requests' : 'Load older requests'}</button>}
    </section>
  </>;
}

function Composer({ session, csrfToken, onRequest, onRotate }: {
  session: Session; csrfToken: string; onRequest: (request: AgentRequest) => void; onRotate: (session: Session) => void;
}) {
  const [prompt, setPrompt] = useState('');
  const [pending, setPending] = useState<Submission>();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [problem, setProblem] = useState('');
  const [rotationError, setRotationError] = useState('');
  const tooLong = new TextEncoder().encode(prompt.trim()).length > 64 * 1024;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || confirm || rotating || !prompt.trim() || tooLong) return;
    const body = pending ?? { requestId: crypto.randomUUID(), prompt };
    setPending(body);
    setBusy(true);
    setProblem('');
    try {
      const { request } = await api<{ request: AgentRequest }>(`${sessionPath(session)}/requests`, { csrfToken, body });
      onRequest({ ...request, prompt: body.prompt });
      setPending(undefined);
      setPrompt('');
    } catch (error) {
      setProblem(message(error));
      const retryable = !(error instanceof ApiError) || error.status >= 500 || error.status === 429 ||
        (error.status === 409 && error.message.includes('already in flight'));
      if (!retryable) setPending(undefined);
    } finally { setBusy(false); }
  }

  async function rotate() {
    setRotating(true);
    setRotationError('');
    try {
      const { session: replacement } = await api<{ session: Session }>(`${sessionPath(session)}/rotate`, { csrfToken });
      onRotate(replacement);
    } catch (error) {
      setRotationError(message(error));
      setConfirm(false);
    } finally { setRotating(false); }
  }

  return <>
    <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
      <h1>Current conversation</h1>
      {!confirm && <button disabled={!!pending || rotating} onClick={() => { setConfirm(true); setRotationError(''); }}>Rotate session</button>}
    </div>
    {confirm && <div role="group" aria-label="Confirm rotation" className="mb-4 space-y-3 rounded-xl border border-line bg-panel p-4">
      <p>Start a new session? You can still read this conversation in history.</p>
      <div className="flex flex-wrap gap-2">
        <button disabled={rotating} className="primary" onClick={rotate}>{rotating ? 'Rotating…' : 'Confirm rotation'}</button>
        <button disabled={rotating} onClick={() => setConfirm(false)}>Cancel</button>
      </div>
    </div>}
    {rotationError && <p role="alert" className="mb-3">{rotationError}</p>}
    <form onSubmit={submit} className="space-y-3 rounded-xl border border-line p-4">
      <label htmlFor="prompt" className="block font-semibold">Prompt</label>
      <textarea id="prompt" rows={3} value={prompt} onChange={(event) => setPrompt(event.target.value)}
        readOnly={!!pending} placeholder="What would you like help with?" className="block w-full resize-y rounded-lg border border-line p-3" />
      <div className="flex flex-wrap items-center gap-3">
        <button className="primary" disabled={!prompt.trim() || tooLong || busy || confirm}>{busy ? 'Sending…' : pending ? 'Retry submission' : 'Send'}</button>
        {pending && !busy && <button type="button" onClick={() => { setPending(undefined); setProblem(''); setPrompt(''); }}>Discard retry</button>}
        {tooLong && <p role="alert">Keep the prompt under 64 KiB.</p>}
      </div>
      {problem && <p role="alert">{problem}{pending && ' Retry to reuse the same request ID and prompt.'}</p>}
    </form>
  </>;
}

function History({ current }: { current: Session }) {
  const [sessions, setSessions] = useState<Session[]>();
  const [selected, setSelected] = useState<Session>();
  const [problem, setProblem] = useState('');

  async function load() {
    setProblem('');
    try {
      const { sessions } = await api<{ sessions: Session[] }>('/api/sessions');
      setSessions(sessions);
      setSelected(sessions.find(({ aggregateId }) => aggregateId === current.aggregateId) ?? sessions[0]);
    } catch (error) { setProblem(message(error)); }
  }
  useEffect(() => { void load(); }, [current.aggregateId]);

  return <>
    <h1 className="mb-5">Session history</h1>
    {problem ? <><p role="alert" className="mb-3">{problem}</p><button onClick={load}>Retry loading sessions</button></> : !sessions && <p role="status">Loading sessions…</p>}
    {sessions?.length === 0 && <p>No sessions were found.</p>}
    {selected && <>
      <label className="flex flex-wrap items-center gap-3 font-semibold">Session
        <select value={selected.aggregateId} onChange={(event) => setSelected(sessions?.find(({ aggregateId }) => aggregateId === event.target.value))}>
          {sessions?.map((session) => <option key={session.aggregateId} value={session.aggregateId}>
            {session.retiredAt ? `Retired · ${date(session.createdAt)}` : `Current · ${date(session.createdAt)}`}
          </option>)}
        </select>
      </label>
      <p className="mt-3 text-sm text-muted">{selected.retiredAt ? `Read-only · Rotated ${date(selected.retiredAt)}` : 'Current session · Read-only history'}</p>
      <Conversation key={selected.aggregateId} session={selected} />
    </>}
  </>;
}

function Workspace({ csrfToken, initial }: { csrfToken: string; initial: Session }) {
  const [session, setSession] = useState(initial);
  const [history, setHistory] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [problem, setProblem] = useState('');

  async function logout() {
    setSigningOut(true);
    setProblem('');
    try {
      await api('/auth/logout', { csrfToken });
      window.location.replace('/signed-out');
    } catch (error) { setProblem(message(error)); setSigningOut(false); }
  }

  return <>
    <header className="border-b border-line bg-panel">
      <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-5 py-4">
        <span className="font-bold tracking-tight">Personal Agent</span>
        <button disabled={signingOut} onClick={logout}>{signingOut ? 'Signing out…' : 'Sign out'}</button>
      </div>
    </header>
    <main className="mx-auto max-w-3xl px-5 py-6 sm:py-10">
      {problem && <p role="alert" className="mb-3">{problem}</p>}
      <nav aria-label="Workspace" className="mb-6 flex flex-wrap gap-2">
        <button aria-pressed={!history} onClick={() => setHistory(false)}>Conversation</button>
        <button aria-pressed={history} onClick={() => setHistory(true)}>History</button>
      </nav>
      <div hidden={history}>
        <Conversation key={session.aggregateId} session={session} composer={(onRequest) =>
          <Composer session={session} csrfToken={csrfToken} onRequest={onRequest} onRotate={setSession} />} />
      </div>
      {history && <History current={session} />}
    </main>
  </>;
}

function App() {
  const [ready, setReady] = useState<{ session: Session; csrfToken: string }>();
  const [problem, setProblem] = useState('');
  const signedOut = window.location.pathname === '/signed-out';

  async function start() {
    setProblem('');
    try {
      const { csrfToken } = await api<{ csrfToken: string }>('/auth/session');
      const { session } = await api<{ session: Session }>('/api/sessions/current', { csrfToken });
      setReady({ session, csrfToken });
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) setProblem(message(error));
    }
  }
  useEffect(() => { if (!signedOut) void start(); }, [signedOut]);

  if (ready) return <Workspace csrfToken={ready.csrfToken} initial={ready.session} />;
  return <main className="mx-auto max-w-3xl space-y-4 px-5 py-10">
    <h1>Personal Agent</h1>
    {signedOut ? <><p>You’re signed out.</p><a className="primary inline-block" href="/auth/login">Sign in</a></> :
      problem ? <><p role="alert">{problem}</p><button onClick={start}>Try again</button></> : <p role="status">Opening your conversation…</p>}
  </main>;
}

createRoot(document.getElementById('root')!).render(<App />);
