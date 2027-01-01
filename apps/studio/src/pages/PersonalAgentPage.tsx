import { useEffect, useState } from 'react';
import { Bot, RefreshCw } from 'lucide-react';
import { cn } from 'cn';
import { studioApi, type PersonalRequest, type PersonalSession } from '@/api/studio';
import { EmptyState, PageContainer, PageHeader } from '@/components/common/Page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

const STATUS_LABELS: Record<PersonalRequest['status'], string> = {
  queued: '排队中', admitted: '运行中', completed: '已完成', failed: '失败',
};
const date = (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false });

export function PersonalAgentPage() {
  const [sessions, setSessions] = useState<PersonalSession[]>([]);
  const [selected, setSelected] = useState<string>();
  const [requests, setRequests] = useState<PersonalRequest[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [requestsLoading, setRequestsLoading] = useState(false);
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    void studioApi.personalSessions().then(({ sessions: items }) => {
      if (!active) return;
      setSessions(items);
      setSelected((current) => items.some((item) => item.aggregateId === current)
        ? current : items[0]?.aggregateId);
    }).catch((cause: unknown) => {
      if (active) setError(cause instanceof Error ? cause.message : '无法加载 Personal Agent 会话');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [version]);

  useEffect(() => {
    if (!selected) { setRequests([]); setNextCursor(null); return; }
    let active = true;
    setError('');
    setRequests([]);
    setNextCursor(null);
    setRequestsLoading(true);
    void studioApi.personalRequests(selected).then((page) => {
      if (!active) return;
      setRequests(page.items);
      setNextCursor(page.nextCursor);
    }).catch((cause: unknown) => {
      if (active) setError(cause instanceof Error ? cause.message : '无法加载请求历史');
    }).finally(() => { if (active) setRequestsLoading(false); });
    return () => { active = false; };
  }, [selected, version]);

  const loadMore = async () => {
    if (!selected || !nextCursor) return;
    const page = await studioApi.personalRequests(selected, nextCursor);
    setRequests((items) => [...items, ...page.items]);
    setNextCursor(page.nextCursor);
  };

  return (
    <PageContainer>
      <PageHeader
        title="Personal Agent"
        subtitle="只读查看你的个人助理会话与请求记录；会话归属由 Personal Agent 按登录用户校验。"
        actions={<Button variant="outline" size="pill" onClick={() => setVersion((value) => value + 1)}>
          <RefreshCw />刷新
        </Button>}
      />
      {error && <div role="alert" className="rounded-xl border border-destructive/30 px-4 py-3 text-sm text-destructive">{error}</div>}
      <div className="grid min-h-[420px] gap-4 lg:grid-cols-[320px_minmax(0,1fr)]">
        <section className="surface-card overflow-hidden p-2" aria-label="Personal Agent 会话">
          {loading ? <p className="p-6 text-sm text-muted-foreground">正在加载会话…</p> : sessions.length === 0 ? (
            <EmptyState title="还没有 Personal Agent 会话" />
          ) : sessions.map((session) => (
            <button
              type="button"
              key={session.aggregateId}
              onClick={() => setSelected(session.aggregateId)}
              className={cn('mb-1 flex w-full flex-col gap-2 rounded-xl px-3 py-3 text-left hover:bg-accent',
                selected === session.aggregateId && 'bg-accent')}
            >
              <span className="flex w-full items-center justify-between gap-2">
                <span className="flex items-center gap-2 font-medium"><Bot className="size-4" />个人会话</span>
                <Badge variant={session.retiredAt ? 'secondary' : 'default'}>{session.retiredAt ? '已轮换' : '当前'}</Badge>
              </span>
              <span className="truncate font-mono text-xs text-muted-foreground">{session.aggregateId}</span>
              <span className="text-xs text-muted-foreground">创建于 {date(session.createdAt)}</span>
            </button>
          ))}
        </section>
        <section className="surface-card p-5" aria-label="会话请求历史">
          <h2 className="mb-4 text-base font-semibold">请求历史</h2>
          {!selected ? <EmptyState title="选择一个会话查看请求" /> : requestsLoading ? (
            <p className="p-6 text-sm text-muted-foreground">正在加载请求…</p>
          ) : requests.length === 0 ? (
            <EmptyState title="这个会话还没有请求" />
          ) : (
            <div className="flex flex-col gap-3">
              {requests.map((request) => (
                <article key={request.id} className="rounded-xl border p-4">
                  <div className="mb-2 flex items-center justify-between gap-3">
                    <Badge variant="outline">{STATUS_LABELS[request.status]}</Badge>
                    <time className="text-xs text-muted-foreground">{date(request.createdAt)}</time>
                  </div>
                  <p className="whitespace-pre-wrap text-sm leading-6">{request.promptPreview || '（无提示词预览）'}</p>
                  {request.answer?.text && <p className="mt-3 line-clamp-3 border-t pt-3 text-sm text-muted-foreground">{request.answer.text}</p>}
                  {request.failure && <p className="mt-3 text-sm text-destructive">{request.failure.reason || request.failure.kind}</p>}
                </article>
              ))}
              {nextCursor && <Button variant="outline" className="self-center" onClick={() => void loadMore()}>加载更多</Button>}
            </div>
          )}
        </section>
      </div>
    </PageContainer>
  );
}
