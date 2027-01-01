import { useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { ApiError, apiFetch } from '@/api/client';
import { Button } from '@/components/ui/button';
import { useAuthStore } from '@/stores/auth';

interface FeedbackKey { threadId: string; messageId: string; version: string }
interface Receipt extends FeedbackKey { requestId: string | null }
interface Snapshot {
  version: string;
  aggregateId: string;
  comments: Array<{ threadId: string; messageId: string; text: string; quote: string }>;
}
interface Launch { action: string; code: string }

export function DocsPocPage() {
  const { requestId = '', artifactId = '' } = useParams();
  const [params] = useSearchParams();
  return <DocsReview renew={params.get('renew') === '1'} sourceUrl={`/api/studio/artifacts/produced/${encodeURIComponent(requestId)}/${encodeURIComponent(artifactId)}/download`} key={`${requestId}/${artifactId}`} path={`/studio/docs-poc/${encodeURIComponent(requestId)}/${encodeURIComponent(artifactId)}`} />;
}

function DocsReview({ path, sourceUrl, renew }: { path: string; sourceUrl: string; renew: boolean }) {
  const signedIn = useAuthStore((state) => state.oidc && !!state.tenantSession);
  const [launch, setLaunch] = useState<Launch | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }

  useEffect(() => {
    if (!signedIn) return;
    const controller = new AbortController();
    void apiFetch<Receipt[]>(`${path}/receipts`, { auth: 'tenant', signal: controller.signal }).then(
      (rows) => { if (!controller.signal.aborted) setReceipts(rows); },
      (cause: unknown) => {
        if (!controller.signal.aborted && !(cause instanceof ApiError && cause.status === 404)) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      },
    );
    return () => controller.abort();
  }, [path, signedIn]);

  const readReceipts = async () => setReceipts(await apiFetch<Receipt[]>(`${path}/receipts`, { auth: 'tenant' }));
  const refresh = async () => {
    setSnapshot(null);
    setReceipts([]);
    await readReceipts();
    setSnapshot(await apiFetch<Snapshot>(`${path}/snapshot`, { auth: 'tenant' }));
  };
  const send = (key: FeedbackKey) => run(async () => {
    try {
      const receipt = await apiFetch<Receipt>(`${path}/send`, { method: 'POST', auth: 'tenant', body: key });
      setReceipts((previous) => [receipt, ...previous.filter((row) => row.messageId !== receipt.messageId || row.threadId !== receipt.threadId)]);
    } catch (cause) {
      await readReceipts().catch(() => undefined);
      throw cause;
    }
  });

  return (
    <main className="mx-auto w-full max-w-3xl space-y-5 px-6 py-8">
      <h1 className="text-xl font-semibold">编辑产物</h1>
      <p className="text-sm text-muted-foreground">在编辑器中修改文档、幻灯片或表格并添加评论。等待保存后，在此刷新并选择要发送给当前会话的评论。编辑授权最长 20 分钟。编辑器会在到期前提示确认保存并续期。</p>
      {renew && <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={saved} onChange={(event) => setSaved(event.target.checked)} />
        我已确认更改已保存，或已另行保存尚未同步的内容。
      </label>}
      <div className="flex flex-wrap items-center gap-2">
        {signedIn && launch ? (
          <form action={launch.action} method="post" target={renew ? '_self' : '_blank'} rel="noopener" onSubmit={() => setTimeout(() => setLaunch(null), 0)}>
            <input type="hidden" name="code" value={launch.code} />
            {renew && <input type="hidden" name="mode" value="renew" />}
            <Button disabled={renew && !saved} type="submit">{renew ? '确认续期' : '在新标签页打开编辑器'}</Button>
          </form>
        ) : (
          <Button disabled={!signedIn || busy || (renew && !saved)} onClick={() => void run(async () => {
            setLaunch(await apiFetch<Launch>(`${path}/launch`, { method: 'POST', auth: 'tenant', timeoutMs: 45_000 }));
          })}>{renew ? '准备续期' : '准备编辑器'}</Button>
        )}
        <Button variant="outline" disabled={!signedIn || busy} onClick={() => void run(refresh)}>刷新已保存的评论</Button>
        {signedIn && <Button asChild variant="link"><a href={sourceUrl} download>下载原文件</a></Button>}
        {snapshot && <Button asChild variant="link"><a href={`/session/${encodeURIComponent(snapshot.aggregateId)}`}>返回会话</a></Button>}
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {signedIn && snapshot && (
        <section className="space-y-3" aria-label="已保存的评论">
          <p className="text-xs text-muted-foreground">版本 <code>{snapshot.version.slice(0, 12)}</code></p>
          {snapshot.comments.length === 0 && <p className="text-sm text-muted-foreground">此版本没有可发送的选区评论。</p>}
          {snapshot.comments.map((comment) => {
            const key = { threadId: comment.threadId, messageId: comment.messageId, version: snapshot.version };
            const receipt = receipts.find((row) => row.threadId === key.threadId && row.messageId === key.messageId);
            return (
              <article key={comment.threadId} className="space-y-2 rounded-lg border p-4 text-sm">
                <blockquote className="break-words text-muted-foreground">{comment.quote}</blockquote>
                <p className="whitespace-pre-wrap break-words">{comment.text}</p>
                {receipt ? (
                  <p className="text-xs text-muted-foreground">已绑定至版本 {receipt.version.slice(0, 12)}，发送记录见下方。</p>
                ) : (
                  <Button size="sm" disabled={busy} onClick={() => void send(key)}>发送给 Agent</Button>
                )}
              </article>
            );
          })}
        </section>
      )}
      {signedIn && receipts.length > 0 && (
        <section className="space-y-3" aria-label="反馈发送记录">
          {receipts.map(({ requestId, threadId, messageId, version }) => (
            <div key={`${threadId}/${messageId}`} className="flex flex-wrap items-center gap-2 text-sm" role="status">
              <span>{requestId ? `Vela 已接收 ${requestId}` : `版本 ${version.slice(0, 12)} 的反馈待确认`}</span>
              {!requestId && <Button size="sm" variant="outline" disabled={busy} onClick={() => void send({ threadId, messageId, version })}>重试发送</Button>}
            </div>
          ))}
        </section>
      )}
    </main>
  );
}
