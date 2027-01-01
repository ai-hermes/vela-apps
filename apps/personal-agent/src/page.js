import { HttpError, uuidPattern } from './http.js';

// Keyset pagination over rows ordered by (created_at, id) DESC. The cursor
// retains PostgreSQL microseconds so rows in the same JavaScript millisecond
// stay reachable.
export function pageParams(params, { extra = [] } = {}) {
  const value = params.get('limit') ?? '50';
  const cursor = params.get('cursor');
  const allowed = new Set(['limit', 'cursor', ...extra]);
  if ([...params.keys()].some((key) => !allowed.has(key) || params.getAll(key).length !== 1)) {
    throw new HttpError(400, 'unexpected query parameters');
  }
  if (!/^(?:[1-9][0-9]?|100)$/.test(value)) throw new HttpError(400, 'invalid page limit');
  if (cursor === null) return { limit: Number(value) };
  const match = /^[A-Za-z0-9_-]{86}$/.test(cursor) &&
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\/(.+)$/.exec(Buffer.from(cursor, 'base64url').toString());
  if (match) {
    const [, createdAt, id] = match;
    const millis = `${createdAt.slice(0, 23)}Z`;
    const ms = Date.parse(millis);
    if (uuidPattern.test(id) && createdAt.slice(0, 4) !== '0000' && Number.isFinite(ms) &&
        new Date(ms).toISOString() === millis && Buffer.from(match[0]).toString('base64url') === cursor) {
      return { limit: Number(value), boundary: [createdAt, id] };
    }
  }
  throw new HttpError(400, 'invalid page cursor');
}
