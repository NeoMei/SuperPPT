import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);
export const SLIDE_WIDTH_PX = 1280;
export const SLIDE_HEIGHT_PX = 720;
export const STATIC_HTML_CSP = "default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'";

function executablePath(candidate: string): string | null {
  try {
    const path = candidate.startsWith('file:') ? fileURLToPath(candidate) : resolve(candidate);
    if (!statSync(path).isFile()) return null;
    accessSync(path, constants.X_OK);
    return path;
  } catch {
    return null;
  }
}

export function findChromeExecutable(): string | null {
  const { env, platform } = process;
  const candidates = [env.SUPERPPT_CHROME_PATH];
  if (platform === 'win32') {
    for (const root of [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.ProgramW6432, env.LOCALAPPDATA]) {
      if (root) candidates.push(join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
  } else if (platform === 'darwin') {
    for (const directory of ['/Applications', join(homedir(), 'Applications')]) {
      for (const name of ['Google Chrome', 'Chromium']) {
        candidates.push(join(directory, `${name}.app`, 'Contents', 'MacOS', name));
      }
    }
  } else {
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
      candidates.push(join('/usr/bin', name));
    }
  }
  const names = platform === 'win32'
    ? ['chrome.exe', 'chromium.exe']
    : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome'];
  for (const directory of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const name of names) candidates.push(join(directory, name));
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    const path = executablePath(candidate);
    if (path) return path;
  }
  return null;
}

async function withChromePage<T>(
  html: string,
  chromePath: string | undefined,
  operation: (run: (argument: string) => Promise<string>, directory: string) => Promise<T>,
): Promise<T> {
  const executable = chromePath === undefined ? findChromeExecutable() : executablePath(chromePath);
  if (!executable) {
    throw new Error(chromePath === undefined
      ? 'Google Chrome or Chromium is required. Set SUPERPPT_CHROME_PATH to the Chrome executable.'
      : `Chrome executable is missing or inaccessible: ${chromePath}`);
  }
  const directory = await mkdtemp(join(tmpdir(), 'superppt-chrome-'));
  try {
    const page = join(directory, 'slide.html');
    await writeFile(page, html, 'utf8');
    return await operation(async argument => {
      const args = [
        '--headless=new',
        '--disable-gpu',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-extensions',
        '--disable-sync',
        '--no-first-run',
        '--no-default-browser-check',
        '--hide-scrollbars',
        `--user-data-dir=${join(directory, 'profile')}`,
        `--window-size=${SLIDE_WIDTH_PX},${SLIDE_HEIGHT_PX}`,
        '--force-device-scale-factor=1',
        argument,
        pathToFileURL(page).href,
      ];
      try {
        const { stdout } = await execFileAsync(executable, args, {
          maxBuffer: 16 * 1024 * 1024, timeout: 30_000, killSignal: 'SIGKILL', windowsHide: true,
        });
        return stdout;
      } catch (error) {
        const failure = error as { code?: unknown; stdout?: string; stderr?: string };
        // Chrome can complete the capture and then time out while tearing down
        // its macOS process. The caller still validates the full capture.
        if (process.platform === 'darwin' && failure.code === 2
          && failure.stderr?.includes('Teardown watchdog expired; recording dump and terminating.')) {
          return failure.stdout ?? '';
        }
        throw error;
      }
    }, directory);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  }
}

export async function dumpChromeDom(html: string, chromePath?: string): Promise<string> {
  return withChromePage(html, chromePath, run => run('--dump-dom'));
}

/** Capture a slide rendered by SuperPPT. Draft HTML must go through the DOM extractor. */
export async function screenshotHtml(html: string, options: { chromePath?: string } = {}): Promise<Buffer> {
  const page = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${STATIC_HTML_CSP}; img-src data:">${html}`;
  return withChromePage(page, options.chromePath, async (run, directory) => {
    const screenshot = join(directory, 'slide.png');
    await run(`--screenshot=${screenshot}`);
    const png = await readFile(screenshot);
    const preview = sharp(png, { failOn: 'error' });
    const { width, height } = await preview.metadata();
    if (width !== SLIDE_WIDTH_PX || height !== SLIDE_HEIGHT_PX) {
      preview.resize(SLIDE_WIDTH_PX, SLIDE_HEIGHT_PX, { fit: 'fill' });
    }
    return preview.png().toBuffer();
  });
}
