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

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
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
  if (response.status === 401) window.location.replace('/auth/login');
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new ApiError(response.status, data?.error ?? `Request failed (${response.status}).`);
  }
  return response.status === 204 ? undefined as T : response.json();
}

export const sessionPath = (session: Session) => `/api/sessions/${session.aggregateId}`;
export const requestDetail = (id: string) => api<{ request: AgentRequest }>(`/api/requests/${id}`);
export const message = (error: unknown) => error instanceof ApiError ? error.message : 'Could not reach Personal Agent. Try again.';
