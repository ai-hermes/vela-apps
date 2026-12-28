export interface CenterArtifact {
  id: string;
  requestId: string;
  aggregateId: string;
  session: string;
  name: string;
  size?: number;
  updatedAt: string | null;
  expiresAt?: string;
  edit: 'ready' | 'expired' | 'unavailable' | 'unsupported';
}

export interface ArtifactFeedback {
  threadId: string;
  messageId: string;
  version: string;
  requestId: string | null;
  createdAt: string | null;
  summary: string | null;
  status: string | null;
}
