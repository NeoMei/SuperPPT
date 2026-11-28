import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { buildPptxFromHtmlSlides } from './html-to-pptx.js';
import { screenshotHtml } from './chrome.js';
import { atomicWrite, taskPath } from '../project/task-store.js';
import { verifyPptx } from './verify-pptx.js';
import type { PptxVerificationReport } from './schemas.js';

export * from './schemas.js';
export * from './svg-assets.js';
export * from './ooxml-craft.js';
export * from './dom-extractor.js';
export * from './html-to-pptx.js';
export * from './verify-pptx.js';

export async function buildAndVerifyHtmlSlide(options: {
  slideId: string;
  html: string;
  pptxPath: string;
  previewPngPath: string;
  trustedRoot?: string;
  chromePath?: string;
}): Promise<{ report: PptxVerificationReport; previewBytes: Buffer }> {
  let { pptxPath, previewPngPath } = options;
  if (!isAbsolute(pptxPath) || !pptxPath.endsWith('.pptx') || !isAbsolute(previewPngPath) || !previewPngPath.endsWith('.png')) {
    throw new Error('Expected absolute .pptx and .png output paths');
  }
  if (options.trustedRoot) {
    const canonicalRoot = await realpath(options.trustedRoot);
    const lexicalRoot = resolve(options.trustedRoot);
    const output = (path: string) => {
      const lexicalPath = relative(lexicalRoot, path);
      const inside = lexicalPath !== '..' && !lexicalPath.startsWith('..' + sep) && !isAbsolute(lexicalPath);
      return taskPath(canonicalRoot, inside ? lexicalPath : relative(canonicalRoot, path));
    };
    [pptxPath, previewPngPath] = await Promise.all([output(pptxPath), output(previewPngPath)]);
  }
  await mkdir(dirname(pptxPath), { recursive: true });
  const temporary = await mkdtemp(join(dirname(pptxPath), '.verified-'));
  const staged = join(temporary, 'slide.pptx');
  try {
    await buildPptxFromHtmlSlides(
      [{ id: options.slideId, html: options.html }],
      staged,
      { trustedRoot: options.trustedRoot, chromePath: options.chromePath },
    );
    const report = await verifyPptx(staged);
    if (report.errors.length || report.slideCount !== 1) {
      throw new Error(`HTML slide verification failed: ${report.errors.join('; ') || 'expected one slide'}`);
    }
    const previewBytes = await screenshotHtml(
      `<style>body{margin:0;overflow:hidden}</style>${report.slidesHtml[0]}`,
      { chromePath: options.chromePath },
    );
    await atomicWrite(previewPngPath, previewBytes);
    await atomicWrite(pptxPath, await readFile(staged));
    return { report, previewBytes };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
