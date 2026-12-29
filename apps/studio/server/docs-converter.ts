import { execFile, execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DOCS_EXPORT_LIMIT, validateDocsSource } from './docs-archive.ts';
import { HttpError } from './http.ts';

const PIN = '09681343eb3d8c4e5b17ce5836486336690f7bd6';
const worker = fileURLToPath(new URL('./convert-markdown.mjs', import.meta.url));
const run = promisify(execFile);

export function docsCheckout(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  try {
    if (!isAbsolute(path)) throw new Error();
    const root = realpathSync(path);
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], {
      env: { PATH: process.env.PATH }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000,
    }).trim();
    if (git('rev-parse', 'HEAD') === PIN && !git('status', '--porcelain', '--untracked-files=no')) return root;
  } catch { /* Only report the expected configuration. */ }
  throw new Error('OPEN_ARTIFACTS_CHECKOUT must be an absolute path to a clean Open Artifacts v0.38.0 checkout');
}

export async function convertMarkdown(bytes: Buffer, checkout: string, timeout = 5000): Promise<Buffer> {
  const work = await mkdtemp(join(realpathSync(tmpdir()), 'studio-docs-'));
  try {
    await writeFile(join(work, 'source.md'), bytes);
    const { stdout } = await run(process.execPath, [
      '--permission', `--allow-fs-read=${checkout}`, `--allow-fs-read=${worker}`,
      `--allow-fs-read=${work}`, `--allow-fs-write=${work}`, '--max-old-space-size=128', worker, checkout, work,
    ], { cwd: work, env: {}, timeout, killSignal: 'SIGKILL', maxBuffer: DOCS_EXPORT_LIMIT, encoding: 'buffer' });
    await validateDocsSource(stdout, true);
    return stdout;
  } catch (error) {
    if ((error as { killed?: boolean; signal?: string }).killed && (error as { signal?: string }).signal === 'SIGKILL') {
      throw new HttpError(504, 'Markdown 转换超时。请下载原文件，或缩短文档后重新发布。');
    }
    throw new HttpError(422, 'Markdown 转换失败。原文件仍可下载。');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
