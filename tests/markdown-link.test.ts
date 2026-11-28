import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { markdownFileImage, markdownFileLink } from '../src/project/markdown-link.js';

test('encodes local file paths before embedding them in Markdown links', () => {
  const windows = process.platform === 'win32';
  const filePath = windows ? 'D:\\tmp\\新 PPT\\report #1.pptx' : '/tmp/新 PPT/report #1.pptx';
  const prefix = windows ? 'file:///D:/tmp/' : 'file:///tmp/';
  assert.equal(
    markdownFileLink('deck.pptx', filePath),
    `[deck.pptx](<${prefix}%E6%96%B0%20PPT/report%20%231.pptx>)`,
  );
});

test('encodes the fallback image destination when the path contains a fragment delimiter', async t => {
  const root = await mkdtemp(join(tmpdir(), 'superppt #1-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = join(root, '实际 样页.png');
  assert.equal(await markdownFileImage('样页', filePath), `![样页](<${pathToFileURL(filePath).href}>)`);
});
