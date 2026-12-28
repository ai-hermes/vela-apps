import { createHash } from 'node:crypto';
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import { HttpError } from './http.ts';

export const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
export const DOCS_SOURCE_LIMIT = 128 * 1024;
export const DOCS_EXPORT_LIMIT = 2 * 1024 * 1024;

export async function boundedBytes(response: Response, limit: number, tooLarge = 'Docs archive is too large'): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  const reader = response.body?.getReader();
  let size = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit) throw new HttpError(413, tooLarge);
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
  return Buffer.concat(chunks, size);
}

function readZip(bytes: Buffer, source: boolean, converted = false): Promise<Map<string, unknown>> {
  const limit = source && !converted ? DOCS_SOURCE_LIMIT : DOCS_EXPORT_LIMIT;
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true, strictFileNames: true }, (error, zip) => {
      if (error || !zip) return reject(error);
      const stop = (cause: unknown) => { zip.close(); reject(cause); };
      if (zip.entryCount > 256) return stop(new Error('too many files'));
      const files = new Map<string, unknown>();
      const seen = new Set<string>();
      let root = '';
      let total = 0;
      zip.on('error', stop);
      zip.on('end', () => { zip.close(); resolve(files); });
      zip.on('entry', (entry: Entry) => {
        const [folder, ...parts] = entry.fileName.split('/');
        root ||= folder;
        const path = parts.join('/');
        const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
        const dir = entry.fileName.endsWith('/');
        total += entry.uncompressedSize;
        if (folder !== root || !folder || !parts.length || seen.has(path.toLowerCase()) || total > limit ||
            (entry.generalPurposeBitFlag & 1) || (mode && mode !== (dir ? 0o040000 : 0o100000))) {
          return stop(new Error('invalid ZIP entry'));
        }
        seen.add(path.toLowerCase());
        const document = /^doc\/(doc\.json|tabs\/[a-z0-9-]{1,64}\.json)$/.test(path);
        if (dir) {
          if (entry.uncompressedSize !== 0 || (source && !['', 'doc/', 'doc/tabs/'].includes(path))) {
            return stop(new Error('invalid ZIP directory'));
          }
          return zip.readEntry();
        }
        const image = converted && /^_blobs\/[a-f0-9]{32}\.(?:png|jpg|jpeg|gif|webp|avif|bmp|ico)$/.test(path);
        if (source && !document && !image && path !== '.artifact.json') return stop(new Error('unsupported file'));
        if (!document && path !== (source ? '.artifact.json' : 'comments.json')) return zip.readEntry();
        void zipJson(zip, entry).then((data) => { files.set(path, data); zip.readEntry(); }, stop);
      });
      zip.readEntry();
    });
  });
}

async function zipJson(zip: ZipFile, entry: Entry): Promise<unknown> {
  const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => error ? reject(error) : resolve(stream!));
  });
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function validateDoc(files: Map<string, unknown>): void {
  const doc = record(files.get('doc/doc.json'));
  const tabs = Object.keys(record(doc.tabs));
  if (doc.format !== 'open-artifacts-docs' || doc.version !== 1 || !tabs.length ||
      tabs.some((tab) => !files.has(`doc/tabs/${tab}.json`))) throw new Error('invalid Docs manifest');
}

export async function validateDocsSource(bytes: Buffer, converted = false): Promise<void> {
  try {
    const files = await readZip(bytes, true, converted);
    validateDoc(files);
    const marker = files.get('.artifact.json');
    if (marker !== undefined && Object.keys(record(marker)).some((key) => !['id', 'title', 'type', 'release'].includes(key))) {
      throw new Error('unsupported artifact marker');
    }
    if (marker !== undefined && record(marker).type !== 'docs') throw new Error('unsupported artifact type');
  } catch {
    throw new HttpError(422, 'Invalid Docs ZIP. Use a v1 native Docs archive with only document files.');
  }
}

export interface DocsComment {
  threadId: string;
  messageId: string;
  text: string;
  quote: string;
  anchor: Record<string, unknown>;
}

export async function readDocsSnapshot(bytes: Buffer) {
  try {
    const files = await readZip(bytes, false);
    validateDoc(files);
    const document = Object.fromEntries([...files].filter(([path]) => path.startsWith('doc/')).sort());
    const threads = record(files.get('comments.json')).threads;
    const comments: DocsComment[] = [];
    for (const raw of Array.isArray(threads) ? threads : []) {
      const thread = record(raw);
      const message = record(Array.isArray(thread.messages) ? thread.messages.at(-1) : null);
      const author = record(message.author).kind;
      if (thread.status !== 'open' || typeof thread.anchor !== 'string' || typeof thread.id !== 'string' ||
          typeof message.id !== 'string' || typeof message.text !== 'string' || !message.text.trim() ||
          (author !== 'user' && author !== 'person')) continue;
      let anchor: Record<string, unknown>;
      try { anchor = record(JSON.parse(thread.anchor)); }
      catch { continue; }
      if (typeof anchor.tab !== 'string' || !files.has(`doc/tabs/${anchor.tab}.json`) || !Array.isArray(anchor.range) ||
          anchor.range.length !== 2 || anchor.range.some((id) => typeof id !== 'string' || !id || id.length > 64)) continue;
      comments.push({ threadId: thread.id, messageId: message.id, text: message.text,
        quote: typeof thread.label === 'string' ? thread.label : '', anchor });
    }
    return { document, comments, version: digest(JSON.stringify({ document, comments })) };
  } catch {
    throw new HttpError(502, 'Open Artifacts did not return a readable Docs snapshot');
  }
}
