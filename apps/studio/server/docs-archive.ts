import { createHash } from 'node:crypto';
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import type { EditableType } from '../shared/docs-poc.ts';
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

const SLIDE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A path segment that is neither a dot file nor a traversal step. */
const SEGMENT = /[A-Za-z0-9][A-Za-z0-9._-]*/;
/** Uploads a Docs archive carries; a deck or workbook may also ship its fonts. */
const IMAGE = /^_blobs\/[a-f0-9]{32}\.(?:png|jpe?g|gif|webp|avif|bmp|ico)$/;
const ASSET = /^_blobs\/[a-f0-9]{32}\.(?:png|jpe?g|gif|webp|avif|bmp|ico|woff2?|ttf|otf)$/;
/** The type's own files, relative to the archive's enclosing folder. */
const CONTENT: Record<EditableType, RegExp> = {
  docs: /^doc\/(doc\.json|tabs\/[a-z0-9-]{1,64}\.json)$/,
  slides: new RegExp(`^project/(?:${SEGMENT.source}/)*${SEGMENT.source}$`),
  sheets: new RegExp(`^sheet/${SEGMENT.source}$`),
};
/** The directories a source archive may declare. */
const FOLDERS: Record<EditableType, RegExp> = {
  docs: /^(?:doc|doc\/tabs)$/,
  slides: new RegExp(`^project(?:/${SEGMENT.source})*$`),
  sheets: /^sheet$/,
};
/** The content files whose text must be JSON. */
const JSON_FILES: Record<EditableType, RegExp> = {
  docs: CONTENT.docs,
  slides: /^project\/deck\.json$/,
  sheets: /^sheet\/(?:sheet\.json|version-names\.json)$/,
};
const TITLE: Record<EditableType, string> = { docs: 'Docs', slides: 'Slides', sheets: 'Sheets' };
const REFUSAL: Record<EditableType, string> = {
  docs: 'Invalid Docs ZIP. Use a v1 native Docs archive with only document files.',
  slides: 'Invalid Slides ZIP. Use a native Slides archive with only project files.',
  sheets: 'Invalid Sheets ZIP. Use a native Sheets archive with only sheet files.',
};

function readZip(bytes: Buffer, source: boolean, type: EditableType, converted = false): Promise<Map<string, unknown>> {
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
        if (dir) {
          const folderPath = path.replace(/\/$/, '');
          if (entry.uncompressedSize !== 0 || (source && folderPath !== '' && !FOLDERS[type].test(folderPath))) {
            return stop(new Error('invalid ZIP directory'));
          }
          return zip.readEntry();
        }
        const content = CONTENT[type].test(path);
        const json = path === (source ? '.artifact.json' : 'comments.json') || JSON_FILES[type].test(path);
        if (source) {
          const upload = (type === 'docs' ? IMAGE : ASSET).test(path) && (type !== 'docs' || converted);
          if (!content && !upload && path !== '.artifact.json') return stop(new Error('unsupported file'));
          if (!json) return zip.readEntry();
        } else if (!content && !json) {
          return zip.readEntry();
        }
        void zipText(zip, entry).then((text) => {
          // A binary asset inside the type's folder is not part of the saved text.
          if (text === null) { if (json) return stop(new Error('unreadable JSON')); return zip.readEntry(); }
          files.set(path, json ? JSON.parse(text) : text);
          zip.readEntry();
        }, stop);
      });
      zip.readEntry();
    });
  });
}

/** An entry's UTF-8 text, or null when its bytes are not text. */
async function zipText(zip: ZipFile, entry: Entry): Promise<string | null> {
  const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => error ? reject(error) : resolve(stream!));
  });
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); }
  catch { return null; }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function validateContent(type: EditableType, files: Map<string, unknown>): void {
  if (type === 'docs') {
    const doc = record(files.get('doc/doc.json'));
    const tabs = Object.keys(record(doc.tabs));
    if (doc.format !== 'open-artifacts-docs' || doc.version !== 1 || !tabs.length ||
        tabs.some((tab) => !files.has(`doc/tabs/${tab}.json`))) throw new Error('invalid Docs manifest');
  } else if (type === 'slides') {
    const deck = record(files.get('project/deck.json'));
    if (!Object.keys(deck).length || (deck.order !== undefined &&
        (!Array.isArray(deck.order) || deck.order.some((id) => typeof id !== 'string' || !SLIDE_ID.test(id))))) {
      throw new Error('invalid Slides manifest');
    }
  } else {
    const id = record(files.get('sheet/sheet.json')).id;
    if (typeof id !== 'string' || !UUID.test(id)) throw new Error('invalid Sheets manifest');
  }
}

export async function validateSource(bytes: Buffer, type: EditableType, converted = false): Promise<void> {
  try {
    const files = await readZip(bytes, true, type, converted);
    validateContent(type, files);
    const marker = files.get('.artifact.json');
    if (marker !== undefined && (Object.keys(record(marker)).some((key) => !['id', 'title', 'type', 'release'].includes(key)) ||
        record(marker).type !== type)) {
      throw new Error('unsupported artifact marker');
    }
  } catch {
    throw new HttpError(422, REFUSAL[type]);
  }
}

export interface ArtifactComment {
  threadId: string;
  messageId: string;
  text: string;
  quote: string;
  anchor: Record<string, unknown>;
}

/** The saved anchor a comment may be sent under, or null when it no longer names content of this type. */
function readAnchor(type: EditableType, raw: string, files: Map<string, unknown>): Record<string, unknown> | null {
  // Sheets anchors a cell range as plain text; Docs and Slides anchor with JSON.
  if (type === 'sheets') return raw.length <= 256 && /^cells:[\w.]+\/[\w.]+\/[\w.]+(?::[\w.]+\/[\w.]+)?$/.test(raw) ? { cells: raw } : null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const anchor = parsed as Record<string, unknown>;
  if (type === 'docs') {
    if (typeof anchor.tab !== 'string' || !files.has(`doc/tabs/${anchor.tab}.json`) || !Array.isArray(anchor.range) ||
        anchor.range.length !== 2 || anchor.range.some((id) => typeof id !== 'string' || !id || id.length > 64)) return null;
    return anchor;
  }
  if (anchor.slide !== undefined && (typeof anchor.slide !== 'string' || !SLIDE_ID.test(anchor.slide) ||
      !files.has(`project/slides/${anchor.slide}.html`))) return null;
  return anchor;
}

export async function readSnapshot(bytes: Buffer, type: EditableType) {
  try {
    const files = await readZip(bytes, false, type);
    validateContent(type, files);
    const document = Object.fromEntries([...files].filter(([path]) => CONTENT[type].test(path)).sort());
    const threads = record(files.get('comments.json')).threads;
    const comments: ArtifactComment[] = [];
    for (const raw of Array.isArray(threads) ? threads : []) {
      const thread = record(raw);
      const message = record(Array.isArray(thread.messages) ? thread.messages.at(-1) : null);
      const author = record(message.author).kind;
      if (thread.status !== 'open' || typeof thread.anchor !== 'string' || typeof thread.id !== 'string' ||
          typeof message.id !== 'string' || typeof message.text !== 'string' || !message.text.trim() ||
          (author !== 'user' && author !== 'person')) continue;
      const anchor = readAnchor(type, thread.anchor, files);
      if (!anchor) continue;
      comments.push({ threadId: thread.id, messageId: message.id, text: message.text,
        quote: typeof thread.label === 'string' ? thread.label : '', anchor });
    }
    return { document, comments, version: digest(JSON.stringify({ document, comments })) };
  } catch {
    throw new HttpError(502, `Open Artifacts did not return a readable ${TITLE[type]} snapshot`);
  }
}
