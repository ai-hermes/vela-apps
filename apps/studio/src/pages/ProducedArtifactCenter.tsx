import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { downloadProducedArtifact } from '@/api/client';
import { studioApi, StudioApiError } from '@/api/studio';
import { DataTable } from '@/components/common/DataTable';
import { Button } from '@/components/ui/button';
import { formatArtifactSize } from '@/data/vela';
import type { ArtifactFeedback, CenterArtifact } from '../../shared/artifact-center.ts';

const STATUS: Record<string, string> = { queued: '排队中', admitted: '处理中', completed: '已完成', failed: '失败' };
const dateLabel = (value: string | null) => value ? new Date(value).toLocaleString('zh-CN') : '—';

type EditState = CenterArtifact['edit'] | 'lost';

function EditArtifact({ item, edit = item.edit, now }: { item: CenterArtifact; edit?: EditState; now: number }) {
  if (item.edit === 'unsupported') return null;
  const expired = edit === 'expired' || (item.expiresAt && Date.parse(item.expiresAt) <= now);
  const reason = expired ? '产物已过期' : edit === 'lost' ? '产物已不可用或会话归属已变更'
    : edit === 'unavailable' ? '编辑器或源文件暂不可用' : null;
  if (reason) return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button variant="outline" size="xs" disabled>编辑</Button>
      <span className="text-xs text-muted-foreground">{reason}</span>
    </span>
  );
  return (
    <Button asChild variant="outline" size="xs">
      <Link to={`/docs-poc/${encodeURIComponent(item.requestId)}/${encodeURIComponent(item.id)}`}>编辑</Link>
    </Button>
  );
}

export function ProducedArtifactCenter() {
  const [page, setPage] = useState<{ cursor?: string; editable: boolean }>({ editable: false });
  const [items, setItems] = useState<CenterArtifact[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editStates, setEditStates] = useState<Record<string, EditState>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now);
  const selected = items.find((item) => item.id === selectedId);
  const updateEdit = useCallback((id: string, edit: EditState) => {
    setEditStates((previous) => ({ ...previous, [id]: edit }));
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void studioApi.centerArtifacts(page, controller.signal).then(
      ({ items: rows, nextCursor }) => {
        if (controller.signal.aborted) return;
        setItems((previous) => page.cursor
          ? [...previous, ...rows.filter((row) => !previous.some((item) => item.id === row.id))]
          : rows);
        setNext(nextCursor);
        setLoading(false);
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : '无法读取产物');
        setLoading(false);
      },
    );
    return () => controller.abort();
  }, [page]);

  const load = (onlyEditable: boolean, cursor?: string) => {
    setError('');
    setLoading(true);
    setPage({ editable: onlyEditable, cursor });
  };

  return (
    <div className="space-y-3">
      <label className="flex w-fit items-center gap-2 text-sm">
        <input type="checkbox" checked={page.editable} onChange={(event) => {
          setItems([]);
          setNext(null);
          setSelectedId(null);
          setEditStates({});
          load(event.target.checked);
        }} />
        可编辑类型
      </label>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(280px,360px)]">
        <div className="min-w-0 space-y-3">
          <DataTable
            data={items}
            rowId={(item) => item.id}
            selectedRowId={selectedId}
            onRowClick={(item) => setSelectedId(item.id)}
            emptyMessage={loading ? '正在读取产物…' : '此页暂无符合条件的产物'}
            columns={[
              { accessorKey: 'name', header: '名称' },
              { accessorKey: 'session', header: '来源会话' },
              { accessorKey: 'updatedAt', header: '更新时间', cell: ({ row }) => dateLabel(row.original.updatedAt) },
              { id: 'edit', header: '操作', enableSorting: false, cell: ({ row }) => (
                <div onClick={(event) => event.stopPropagation()}>
                  <EditArtifact item={row.original} edit={editStates[row.original.id]} now={now} />
                </div>
              ) },
            ]}
          />
          {(next || error) && (
            <Button variant="outline" size="pill" disabled={loading} onClick={() => load(page.editable, error ? page.cursor : next ?? undefined)}>
              {loading ? '正在读取…' : error ? '重试' : '加载更多产物'}
            </Button>
          )}
        </div>
        {selected && (
          <ProducedDetail key={selected.id} item={selected} now={now} edit={editStates[selected.id]}
            onClose={() => setSelectedId(null)} onEditState={updateEdit} />
        )}
      </div>
    </div>
  );
}

function ProducedDetail({ item, now, edit, onClose, onEditState }: {
  item: CenterArtifact; now: number; edit?: EditState; onClose: () => void; onEditState: (id: string, edit: EditState) => void;
}) {
  const [feedback, setFeedback] = useState<ArtifactFeedback[]>();
  const [error, setError] = useState('');
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const panel = useRef<HTMLElement>(null);

  useEffect(() => {
    panel.current?.scrollIntoView({ block: 'nearest' });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void studioApi.centerArtifact(item, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        onEditState(item.id, result.artifact.edit);
        setFeedback(result.feedback);
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        const lost = cause instanceof StudioApiError && cause.status === 404;
        onEditState(item.id, lost ? 'lost' : 'unavailable');
        setError(lost ? '无法读取此产物的反馈记录' : cause instanceof Error ? cause.message : '无法读取反馈记录');
      },
    );
    return () => controller.abort();
  }, [item, onEditState]);

  const download = async () => {
    setDownloading(true);
    setDownloadError('');
    try { await downloadProducedArtifact(item.requestId, item.id, item.name); }
    catch (cause) { setDownloadError(cause instanceof Error ? cause.message : '下载失败'); }
    finally { setDownloading(false); }
  };

  return (
    <aside ref={panel} aria-label="产物详情" className="min-w-0 space-y-4 rounded-lg border bg-card p-4">
      <div className="flex items-start justify-between gap-3">
        <h2 className="break-all text-sm font-medium">{item.name}</h2>
        <Button variant="ghost" size="xs" onClick={onClose}>关闭</Button>
      </div>
      <p className="text-xs text-muted-foreground">{formatArtifactSize(item.size)} · {dateLabel(item.updatedAt)}</p>
      <div className="flex flex-wrap gap-2">
        <EditArtifact item={item} edit={edit} now={now} />
        <Button variant="outline" size="xs" disabled={downloading} onClick={() => void download()}>下载</Button>
        <Button asChild variant="link" size="xs">
          <Link to={`/session/${encodeURIComponent(item.aggregateId)}`}>返回来源会话</Link>
        </Button>
      </div>
      {downloadError && <p role="alert" className="text-sm text-destructive">{downloadError}</p>}
      <section aria-label="反馈记录" className="space-y-2 border-t pt-3 text-sm">
        <h3 className="font-medium">反馈记录</h3>
        {error ? <p role="alert" className="text-destructive">{error}</p>
          : !feedback ? <p role="status" className="text-muted-foreground">正在读取反馈…</p>
            : feedback.length === 0 ? <p className="text-muted-foreground">暂无反馈记录</p>
              : <ul className="divide-y">
                {feedback.map((row) => (
                  <li key={JSON.stringify([row.threadId, row.messageId])} className="space-y-1 py-2">
                    <p className="break-words">{row.summary || '无评论摘要'}</p>
                    <p className="text-xs text-muted-foreground">
                      <time dateTime={row.createdAt ?? undefined}>{dateLabel(row.createdAt)}</time>
                      {' · '}{row.requestId
                        ? row.status ? `Vela ${STATUS[row.status] ?? row.status}` : 'Vela 已接收，状态暂不可用'
                        : '发送待确认'}
                    </p>
                  </li>
                ))}
              </ul>}
      </section>
    </aside>
  );
}
