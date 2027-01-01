import { z } from 'zod';
import { HttpError, json, parse, readJson } from './http.js';
import { pageParams } from './page.js';
import { withOwner } from './scheduler.js';

const memoryFields = 'id, collection, text, created_at AS "createdAt", expires_at AS "expiresAt"';
const deleteInput = z.strictObject({ ids: z.array(z.uuid()).min(1).max(64) });
const maxQueryBytes = 2048;

// Browser routes for the signed-in user's own memory partition. The same
// transaction-local RLS scope (personal_agent.memory_user) as the MCP tools
// keeps every read and delete bound to the authenticated owner.
function withMemory(pool, options, user, run) {
  return withOwner(pool, options, user, async (db, owner) => {
    await db.query("SELECT set_config('personal_agent.memory_user', $1, true)", [owner ?? '']);
    return run(db, owner);
  });
}

function searchQuery(url) {
  const q = url.searchParams.get('q');
  if (typeof q !== 'string' || !q.trim() || q.includes('\0') || !q.isWellFormed() || Buffer.byteLength(q) > maxQueryBytes) {
    throw new HttpError(400, 'invalid memory search query');
  }
  return q;
}

export function memoryRoutes(pool, options) {
  return async (req, res, url, user) => {
    const search = req.method === 'GET' && url.pathname === '/api/memories/search';
    if (search || (req.method === 'GET' && url.pathname === '/api/memories')) {
      const q = search ? searchQuery(url) : undefined;
      const page = pageParams(url.searchParams, { extra: search ? ['q'] : [] });
      const rows = await withMemory(pool, options, user, async (db, owner) => {
        const { rows } = await db.query(`SELECT ${memoryFields},
          to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorTime"
          FROM personal_agent.memories
          WHERE user_id = $1 AND expires_at > now()${search ? ' AND strpos(lower(text), lower($3)) > 0' : ''}
          ${page.boundary ? `AND (created_at, id) < ($${search ? 4 : 3}::timestamptz, $${search ? 5 : 4}::uuid)` : ''}
          ORDER BY created_at DESC, id DESC LIMIT $2`,
        [owner, page.limit + 1, ...(search ? [q] : []), ...(page.boundary ?? [])]);
        return rows;
      });
      const memories = rows.slice(0, page.limit);
      const last = memories.at(-1);
      const nextCursor = rows.length > page.limit ? Buffer.from(`${last.cursorTime}/${last.id}`).toString('base64url') : null;
      json(res, 200, { memories: memories.map(({ cursorTime, ...item }) => item), nextCursor });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/memories/delete') {
      const { ids } = parse(deleteInput, await readJson(req));
      const { rowCount } = await withMemory(pool, options, user, async (db, owner) => {
        const { rowCount } = await db.query('DELETE FROM personal_agent.memories WHERE user_id = $1 AND id = ANY($2::uuid[])', [owner, ids]);
        return { rowCount };
      });
      json(res, 200, { deleted: rowCount });
      return true;
    }
    return false;
  };
}
