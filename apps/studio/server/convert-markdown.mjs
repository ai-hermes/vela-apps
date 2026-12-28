import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [checkout, work] = process.argv.slice(2);
const upstream = (path) => import(pathToFileURL(join(checkout, 'packages/type-server/src', path)));
const { readImport, docFromImport } = await upstream('docs/import.ts');
const { archiveEntries, writeZip } = await upstream('archive.ts');
const bytes = await readFile(join(work, 'source.md'));
const root = join(work, 'document');
docFromImport(join(root, 'doc'), await readImport('document.md', bytes), { bytes: bytes.length });
const entries = (await archiveEntries(root)).filter(({ name }) =>
  /^document\/(doc\/(doc\.json|tabs\/[a-z0-9-]+\.json)|_blobs\/[a-f0-9]{32}\.(?:png|jpg|jpeg|gif|webp|avif|bmp|ico))$/.test(name));
await writeZip(entries, (chunk) => new Promise((resolve, reject) => {
  process.stdout.write(chunk, (error) => error ? reject(error) : resolve());
}));
