import type { Db } from './db.ts';
import { HttpError } from './http.ts';

export interface DocsPoc {
  studioOrigin: string;
  editorOrigin: string;
  editorServiceOrigin?: string;
  secret: string;
  checkout?: string;
  convert?: (bytes: Buffer) => Promise<Buffer>;
}

export const EDITOR_ID = /^art_[0-9a-z]{10,40}$/;

export async function editorFetch(config: DocsPoc, path: string, options: {
  bytes?: Buffer;
  json?: { id: string };
  importToken?: string | null;
  allowMissing?: boolean;
} = {}): Promise<Response> {
  const { bytes, json, importToken, allowMissing } = options;
  const response = await fetch(`${config.editorServiceOrigin ?? config.editorOrigin}${path}`, {
    method: bytes || json ? 'POST' : 'GET',
    headers: {
      ...(config.editorServiceOrigin ? {
        'x-forwarded-host': new URL(config.editorOrigin).host,
        'x-forwarded-proto': 'https',
      } : {}),
      'x-vela-docs-service': config.secret,
      ...(importToken ? { 'x-vela-docs-import': importToken } : {}),
      ...(bytes || json ? { 'Content-Type': bytes ? 'application/zip' : 'application/json', Origin: config.editorOrigin } : {}),
    },
    body: bytes ? new Uint8Array(bytes) : json ? JSON.stringify(json) : undefined,
    redirect: 'error', signal: AbortSignal.timeout(7000),
  }).catch(() => { throw new HttpError(502, 'Open Artifacts is unavailable'); });
  if (!response.ok && !(allowMissing && response.status === 404)) {
    await response.body?.cancel();
    throw new HttpError(502, 'Open Artifacts could not read, import, or remove this document');
  }
  return response;
}

export async function reconcileDocsImports(db: Db, config: DocsPoc): Promise<void> {
  for (let count = 0; count < 10; count++) {
    const found = await db.transaction(async (client) => {
      const { rows: [claim] } = await client.query<{
        token: string; import_started: boolean; editor_id: string | null; recovery_elapsed: boolean;
      }>(`
        SELECT token, import_started, editor_id, expires_at + interval '24 hours' <= now() AS recovery_elapsed
        FROM docs_import_claims
        WHERE expires_at<=now() AND COALESCE(reconcile_after, expires_at)<=now()
        ORDER BY COALESCE(reconcile_after, expires_at) LIMIT 1 FOR UPDATE SKIP LOCKED`);
      if (!claim) return false;
      const { token, editor_id: id } = claim;
      try {
        if (claim.import_started && !id) {
          const lookup = await editorFetch(config, '/plugins/vela-studio/imported', { importToken: token });
          const { editorId } = await lookup.json();
          if (editorId !== null && (typeof editorId !== 'string' || !EDITOR_ID.test(editorId))) throw new Error('Invalid import lookup');
          // Require a successful empty lookup after the recovery window. An unreachable host
          // may still have a copy or an import in flight.
          if (editorId === null && claim.recovery_elapsed) {
            await client.query('DELETE FROM docs_import_claims WHERE token=$1', [token]);
            return true;
          }
          // Store the ID before trashing. The host's catalog listing excludes trashed copies.
          // Keep polling an empty result in case the host finishes an import after a lost response.
          await client.query(`UPDATE docs_import_claims SET active=false, editor_id=$2,
            reconcile_after=CASE WHEN $2::text IS NULL THEN now()+interval '1 hour' ELSE now() END WHERE token=$1`, [token, editorId]);
          return true;
        }
        if (id && !(await client.query('SELECT 1 FROM docs_copies WHERE editor_id=$1', [id])).rowCount) {
          // Mapping promotion locks/removes this same claim before inserting the copy.
          for (const action of ['delete', 'purge']) {
            const response = await editorFetch(config, `/api/open-artifacts.artifacts.${action}`, {
              importToken: token, json: { id }, allowMissing: true,
            });
            await response.body?.cancel();
          }
        }
        await client.query('DELETE FROM docs_import_claims WHERE token=$1', [token]);
      } catch (error) {
        await client.query(`UPDATE docs_import_claims SET active=false,
          reconcile_after=now()+CASE WHEN editor_id IS NULL THEN interval '1 hour' ELSE interval '1 minute' END
          WHERE token=$1`, [token]);
        console.warn('Docs import reconciliation will retry', error instanceof Error ? error.message : 'Unknown error');
      }
      return true;
    });
    if (!found) return;
  }
}

export function startDocsReconciliation(db: Db, config: DocsPoc) {
  let running: Promise<void> | undefined;
  const run = () => {
    running ??= reconcileDocsImports(db, config).catch(() => {
      console.warn('Docs import reconciliation could not query its claims');
    }).finally(() => { running = undefined; });
  };
  const timer = setInterval(run, 60_000);
  run();
  return async () => { clearInterval(timer); await running; };
}
