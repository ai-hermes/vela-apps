export type Session = { aggregateId: string; createdAt: string; retiredAt: string | null };
export type AgentRequest = {
  id: string;
  status: 'queued' | 'admitted' | 'completed' | 'failed';
  prompt?: string;
  promptPreview?: string;
  promptTruncated?: boolean;
  waiting?: boolean;
  lastError?: string;
  answer?: { text: string };
  failure?: { kind: string; reason?: string };
};
export type RequestPage = { items: AgentRequest[]; nextCursor: string | null };
export type Submission = { requestId: string; prompt: string };
export type PendingSubmission = { session: Session; body: Submission };

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(path: string, write?: { csrfToken: string; body?: Submission }): Promise<T> {
  const response = await fetch(path, write && {
    method: 'POST',
    headers: {
      'X-CSRF-Token': write.csrfToken,
      ...(write.body && { 'Content-Type': 'application/json' }),
    },
    body: JSON.stringify(write.body),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new ApiError(response.status, data?.error ?? `Request failed (${response.status}).`);
  }
  return response.status === 204 ? undefined as T : response.json();
}

export const authSession = () => api<{ csrfToken: string }>('/auth/session');
const sessionsForLogin = () => api<{ sessions: Session[] }>('/api/sessions');
const accountChanged = () =>
  new ApiError(403, 'The signed-in account changed. Sign back into the original account in another tab to continue.');

export function createWriter(csrfToken: string) {
  return async function write<T>(path: string, options?: { session: Session; body?: Submission }): Promise<T> {
    const sentToken = csrfToken;
    try {
      return await api<T>(path, { csrfToken: sentToken, body: options?.body });
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 403 || error.message !== 'invalid CSRF token or origin') {
        throw error;
      }
      const refreshed = await authSession();
      if (refreshed.csrfToken === sentToken) throw error;
      if (options) {
        // Session IDs are scoped to their owner and remain in history after rotation.
        const { sessions } = await sessionsForLogin();
        if (!sessions.some(({ aggregateId }) => aggregateId === options.session.aggregateId)) {
          throw accountChanged();
        }
      }
      const result = await api<T>(path, { csrfToken: refreshed.csrfToken, body: options?.body });
      if (csrfToken === sentToken) csrfToken = refreshed.csrfToken;
      return result;
    }
  };
}

export type Writer = ReturnType<typeof createWriter>;
export async function replacementSession(previous: Session) {
  const { sessions } = await sessionsForLogin();
  if (!sessions.some(({ aggregateId }) => aggregateId === previous.aggregateId)) throw accountChanged();
  const current = sessions.find(({ retiredAt }) => retiredAt === null);
  if (!current || current.aggregateId === previous.aggregateId) {
    throw new Error('Could not find the replacement conversation.');
  }
  return current;
}

export const sessionWasRotated = (error: unknown) =>
  error instanceof ApiError && error.status === 409 && error.message === 'session has been rotated';

export const sessionPath = (session: Session) => `/api/sessions/${session.aggregateId}`;
export const submitPrompt = (write: Writer, submission: PendingSubmission) =>
  write<{ request: AgentRequest }>(`${sessionPath(submission.session)}/requests`, submission);
export const requestDetail = (id: string) => api<{ request: AgentRequest }>(`/api/requests/${id}`);
export const message = (error: unknown) => error instanceof ApiError ? error.message : 'Could not reach Personal Agent. Try again.';
