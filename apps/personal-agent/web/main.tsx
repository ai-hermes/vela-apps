import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { api, ApiError, authSession, createWriter, message, replacementSession, sessionPath, sessionWasRotated, submitPrompt,
  type AgentRequest, type PendingSubmission, type RequestPage, type Session, type Writer } from './api';
import { MemoriesView } from './MemoriesView';
import { NotificationsView } from './NotificationsView';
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

function Composer({ session, write, pending, setPending, onRequest, onRotate, onStaleSession }: {
  session: Session; write: Writer; pending: PendingSubmission | undefined;
  setPending: (pending: PendingSubmission | undefined) => void;
  onRequest: (request: AgentRequest) => void; onRotate: (session: Session) => void;
  onStaleSession: () => Promise<void>;
}) {
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [problem, setProblem] = useState('');
  const [rotationError, setRotationError] = useState('');
  const [needsLogin, setNeedsLogin] = useState(false);
  const prompt = pending?.body.prompt ?? draft;
  const retiredRetry = pending !== undefined && pending.session.aggregateId !== session.aggregateId;
  const tooLong = new TextEncoder().encode(prompt.trim()).length > 64 * 1024;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || confirm || rotating || retiredRetry || !prompt.trim() || tooLong) return;
    const submission = pending ?? { session, body: { requestId: crypto.randomUUID(), prompt } };
    setPending(submission);
    setBusy(true);
    setProblem('');
    setNeedsLogin(false);
    try {
      const { request } = await submitPrompt(write, submission);
      onRequest({ ...request, prompt: submission.body.prompt });
      setPending(undefined);
      setDraft('');
    } catch (error) {
      setProblem(message(error));
      setNeedsLogin(error instanceof ApiError && error.status === 401);
      if (sessionWasRotated(error)) {
        await onStaleSession();
      } else if (!pending && error instanceof ApiError && [400, 409, 413, 422].includes(error.status) &&
        !error.message.includes('already in flight')) {
        setPending(undefined);
      }
    } finally { setBusy(false); }
  }

  async function rotate() {
    setRotating(true);
    setRotationError('');
    try {
      const { session: replacement } = await write<{ session: Session }>(`${sessionPath(session)}/rotate`, { session });
      onRotate(replacement);
    } catch (error) {
      setRotationError(message(error));
      setConfirm(false);
      if (sessionWasRotated(error)) await onStaleSession();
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
      <textarea id="prompt" rows={3} value={prompt} onChange={(event) => setDraft(event.target.value)}
        readOnly={!!pending} placeholder="What would you like help with?" className="block w-full resize-y rounded-lg border border-line p-3" />
      <div className="flex flex-wrap items-center gap-3">
        <button className="primary" disabled={!prompt.trim() || tooLong || busy || confirm || retiredRetry}>{busy ? 'Sending…' : pending ? 'Retry submission' : 'Send'}</button>
        {pending && !busy && <button type="button" onClick={() => { setPending(undefined); setProblem(''); setDraft(''); setNeedsLogin(false); }}>Discard retry</button>}
        {tooLong && <p role="alert">Keep the prompt under 64 KiB.</p>}
      </div>
      {retiredRetry
        ? <p role="alert">This submission belongs to the retired conversation. Check History for its outcome, then discard the retry to start a new prompt.</p>
        : problem && <p role="alert">{problem}{pending && ' Retry to reuse the same request ID and prompt.'}</p>}
      {needsLogin && <a href="/auth/login" target="_blank" rel="noopener">Sign in again in a new tab</a>}
    </form>
  </>;
}

function History({ current, target }: { current: Session; target?: string }) {
  const [sessions, setSessions] = useState<Session[]>();
  const [selected, setSelected] = useState<Session>();
  const [problem, setProblem] = useState('');

  async function load() {
    setProblem('');
    try {
      const { sessions } = await api<{ sessions: Session[] }>('/api/sessions');
      setSessions(sessions);
      setSelected(sessions.find(({ aggregateId }) => aggregateId === (target ?? current.aggregateId)) ?? sessions[0]);
    } catch (error) { setProblem(message(error)); }
  }
  useEffect(() => { void load(); }, [current.aggregateId, target]);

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

type Tab = 'conversation' | 'history' | 'notifications' | 'memories';

function Workspace({ write, initial }: { write: Writer; initial: Session }) {
  const [session, setSession] = useState(initial);
  const [pending, setPending] = useState<PendingSubmission>();
  const [tab, setTab] = useState<Tab>('conversation');
  const [targetSession, setTargetSession] = useState<string>();
  const show = (next: Tab) => () => { setTab(next); setTargetSession(undefined); };
  const [signingOut, setSigningOut] = useState(false);
  const [problem, setProblem] = useState('');
  const [sessionNotice, setSessionNotice] = useState('');

  async function refreshCurrent() {
    try {
      setSession(await replacementSession(session));
      setSessionNotice('The conversation was rotated in another tab. The current conversation is now open.');
    } catch (error) { setSessionNotice(`Could not open the current conversation. ${message(error)}`); }
  }

  async function logout() {
    setSigningOut(true);
    setProblem('');
    try {
      await write('/auth/logout', { session });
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
      {sessionNotice && <p role="status" className="mb-3">{sessionNotice}</p>}
      <nav aria-label="Workspace" className="mb-6 flex flex-wrap gap-2">
        <button aria-pressed={tab === 'conversation'} onClick={show('conversation')}>Conversation</button>
        <button aria-pressed={tab === 'history'} onClick={show('history')}>History</button>
        <button aria-pressed={tab === 'notifications'} onClick={show('notifications')}>Notifications</button>
        <button aria-pressed={tab === 'memories'} onClick={show('memories')}>Memories</button>
      </nav>
      <div hidden={tab !== 'conversation'}>
        <Conversation key={session.aggregateId} session={session} composer={(onRequest) =>
          <Composer session={session} write={write} pending={pending} setPending={setPending} onRequest={onRequest}
            onRotate={(replacement) => { setSession(replacement); setSessionNotice(''); }} onStaleSession={refreshCurrent} />} />
      </div>
      {tab === 'history' && <History current={session} target={targetSession} />}
      {tab === 'notifications' && <NotificationsView write={write}
        onOpenSession={(aggregateId) => { setTargetSession(aggregateId); setTab('history'); }} />}
      {tab === 'memories' && <MemoriesView write={write} />}
    </main>
  </>;
}

function App() {
  const [ready, setReady] = useState<{ session: Session; write: Writer }>();
  const [problem, setProblem] = useState('');
  const signedOut = window.location.pathname === '/signed-out';

  async function start() {
    setProblem('');
    try {
      const { csrfToken } = await authSession();
      const write = createWriter(csrfToken);
      const { session } = await write<{ session: Session }>('/api/sessions/current');
      setReady({ session, write });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) window.location.replace('/auth/login');
      else setProblem(message(error));
    }
  }
  useEffect(() => { if (!signedOut) void start(); }, [signedOut]);

  if (ready) return <Workspace write={ready.write} initial={ready.session} />;
  return <main className="mx-auto max-w-3xl space-y-4 px-5 py-10">
    <h1>Personal Agent</h1>
    {signedOut ? <><p>You’re signed out.</p><a className="primary inline-block" href="/auth/login">Sign in</a></> :
      problem ? <><p role="alert">{problem}</p><button onClick={start}>Try again</button></> : <p role="status">Opening your conversation…</p>}
  </main>;
}

createRoot(document.getElementById('root')!).render(<App />);
