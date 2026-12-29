import { useEffect, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ApiError, message, requestDetail, type AgentRequest } from './api';

const labels = { queued: 'Queued', admitted: 'Running', completed: 'Completed', failed: 'Failed' };

export function RequestCard({ initial }: { initial: AgentRequest }) {
  const [detail, setDetail] = useState<AgentRequest>();
  const [problem, setProblem] = useState('');
  const [attempt, setAttempt] = useState(0);
  const request = detail ?? initial;
  const active = request.status === 'queued' || request.status === 'admitted';
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let timer = window.setTimeout(poll, 1200);
    async function poll() {
      try {
        const { request } = await requestDetail(initial.id);
        if (cancelled) return;
        setDetail(request);
        setProblem('');
        if (request.status === 'queued' || request.status === 'admitted') timer = window.setTimeout(poll, 1200);
      } catch (error) {
        if (cancelled) return;
        setProblem(message(error));
        if (!(error instanceof ApiError) || error.status === 429 || error.status >= 500) {
          timer = window.setTimeout(poll, 3000);
        }
      }
    }
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [active, initial.id, attempt]);

  async function showPrompt() {
    try {
      setDetail((await requestDetail(initial.id)).request);
      setProblem('');
    } catch (error) { setProblem(message(error)); }
  }

  return <article className="space-y-3 border-b border-line py-5 last:border-0">
    <p className="ml-auto w-fit max-w-full whitespace-pre-wrap rounded-xl bg-panel px-4 py-2 [overflow-wrap:anywhere]">
      {request.prompt ?? request.promptPreview ?? 'Prompt unavailable'}
    </p>
    {request.prompt === undefined && request.promptTruncated && <button className="ml-auto block" onClick={showPrompt}>Show full prompt</button>}
    <p role="status" className="text-sm font-semibold text-muted">{labels[request.status]}{request.waiting && active ? ' · Waiting for input' : ''}</p>
    {request.status === 'completed' && (request.answer?.text
      ? <div className="answer"><Markdown skipHtml remarkPlugins={[remarkGfm]} components={{ img: ({ alt }) => alt ?? null }}>{request.answer.text}</Markdown></div>
      : <p>No text answer was returned.</p>)}
    {request.status === 'failed' && <p>{[request.failure?.kind.replaceAll('_', ' '), request.failure?.reason, request.lastError].filter(Boolean).join(' · ') || 'The request failed.'}</p>}
    {request.status === 'queued' && request.lastError && <p>{request.lastError}</p>}
    {problem && <div className="flex flex-wrap items-center gap-2"><p role="alert">{problem}</p>
      {active && <button onClick={() => setAttempt(attempt + 1)}>Retry status check</button>}
    </div>}
  </article>;
}
