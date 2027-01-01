import { useEffect, useState } from 'react';
import { listNotifications, markNotification, message, type Notification, type Writer } from './api';
import { date, describeSchedule, summarizeResult } from './format';

export function NotificationsView({ write, onOpenSession }: {
  write: Writer; onOpenSession: (aggregateId: string) => void;
}) {
  const [items, setItems] = useState<Notification[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [problem, setProblem] = useState('');
  const [updating, setUpdating] = useState<string | null>(null);

  useEffect(() => { void load(null); }, []);

  async function load(nextCursor: string | null) {
    setBusy(true);
    setProblem('');
    try {
      const page = await listNotifications(nextCursor);
      setItems((previous) => nextCursor ? [...previous, ...page.notifications] : page.notifications);
      setCursor(page.nextCursor);
      setLoaded(true);
    } catch (error) { setProblem(message(error)); }
    finally { setBusy(false); }
  }

  async function toggle(notification: Notification) {
    setUpdating(notification.id);
    setProblem('');
    try {
      const { notification: updated } = await markNotification(write, notification.id, !notification.readAt);
      setItems((previous) => previous.map((item) => item.id === updated.id ? updated : item));
    } catch (error) { setProblem(message(error)); }
    finally { setUpdating(null); }
  }

  function open(notification: Notification) {
    if (!notification.aggregateId) return;
    if (!notification.readAt) void markNotification(write, notification.id, true).catch(() => {});
    onOpenSession(notification.aggregateId);
  }

  return <section aria-label="Notifications">
    <h1 className="mb-5">Notifications</h1>
    {busy && !loaded && <p role="status">Loading notifications…</p>}
    {loaded && items.length === 0 && <p className="py-6 text-muted">No notifications yet.</p>}
    <ul className="space-y-3">
      {items.map((notification) => (
        <li key={notification.id} className={`space-y-2 rounded-xl border border-line p-4 ${notification.readAt ? '' : 'border-accent bg-panel'}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-semibold">{notification.readAt ? 'Read' : 'Unread'} · {notification.status === 'completed' ? 'Completed' : 'Failed'} · {date(notification.createdAt)}</p>
            <div className="flex flex-wrap gap-2">
              <button disabled={updating === notification.id} onClick={() => toggle(notification)}>
                {notification.readAt ? 'Mark unread' : 'Mark read'}
              </button>
              {notification.aggregateId && <button onClick={() => open(notification)}>Open session</button>}
            </div>
          </div>
          <p className="text-sm text-muted">{describeSchedule(notification)}</p>
          {summarizeResult(notification.result) && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{summarizeResult(notification.result)}</p>}
        </li>
      ))}
    </ul>
    {problem && <p role="alert" className="my-3">{problem}</p>}
    {(cursor || problem) && <button disabled={busy} onClick={() => load(cursor)}>{problem ? 'Retry loading notifications' : 'Load older notifications'}</button>}
  </section>;
}
