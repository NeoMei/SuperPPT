import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function findObsidianVault(directory: string): Promise<string | undefined> {
  let current = await realpath(directory);
  while (true) {
    try {
      if ((await lstat(join(current, '.obsidian'))).isDirectory()) return current;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined;
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function vaultLinkTarget(filePath: string, vaultRoot?: string): string | undefined {
  if (!vaultRoot) return undefined;
  const path = relative(vaultRoot, filePath);
  if (!path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) return undefined;
  const target = path.split(sep).join('/');
  return /[#^|\[\]\\\r\n]/.test(target) ? undefined : target;
}

/** Build a Markdown link that survives paths with spaces, Unicode, fragments, and query characters. */
export function markdownFileLink(label: string, filePath: string, vaultRoot?: string): string {
  const target = vaultLinkTarget(filePath, vaultRoot);
  return target ? `[[${target}|${label}]]` : `[${label}](<${pathToFileURL(filePath).href}>)`;
}

export async function markdownFileImage(label: string, filePath: string): Promise<string> {
  const target = vaultLinkTarget(filePath, await findObsidianVault(dirname(filePath)));
  return target ? `![[${target}|${label}]]` : `![${label}](<${filePath}>)`;
}

export const markdownNamedFileLink = (filePath: string): string => (
  markdownFileLink(basename(filePath), filePath)
);
