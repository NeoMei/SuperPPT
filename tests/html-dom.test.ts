import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { dumpChromeDom, screenshotHtml } from '../src/html-deck/chrome.js';
import { extractSlideLayoutFromHtml, findChromeExecutable } from '../src/html-deck/dom-extractor.js';
import { renderCircleIconPng, renderCoverBgPng } from '../src/html-deck/svg-assets.js';

const chromePath = findChromeExecutable() ?? undefined;
const browserTest = { skip: !chromePath };

function slide(content: string, head = ''): string {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">${head}</head>
  <body style="margin:0"><main class="slide" data-pptx-slide style="width:1280px;height:720px;position:relative">
    ${content}
  </main></body></html>`;
}

test('extracts an exact CSS canvas, styled editable text, and real chart values', browserTest, async () => {
  const layout = await extractSlideLayoutFromHtml(slide(`
    <h1 class="title">中文 <strong>标题</strong> &lt;/script&gt;</h1>
    <div data-pptx-chart="doughnut" data-categories='["甲","乙"]' data-values='[83,17]'
         data-colors='["#0D9488","#0F294A"]' style="width:220px;height:220px"></div>
  `, '<style>html[lang="zh-CN"] body > main:first-child .title {position:absolute;left:96px;top:0;margin:0;color:#123456} </style>'), {
    slideId: 'real-slide',
    chromePath,
  });
  assert.equal(layout.id, 'real-slide');
  const title = layout.elements.find(el => el.kind === 'text');
  assert.equal(title?.xIn, 1);
  assert.ok(title.paragraphs[0]?.runs.some(run => run.text === '标题' && run.bold));
  assert.equal(title.paragraphs[0]?.runs.map(run => run.text).join(''), '中文 标题 </script>');
  assert.equal(title.paragraphs[0]?.runs[0]?.color, '#123456');
  const chart = layout.elements.find(el => el.kind === 'doughnut');
  assert.deepEqual(chart?.values, [83, 17]);
});

test('rejects a canvas that misses the exact dimensions and multiple slide roots', browserTest, async () => {
  await assert.rejects(extractSlideLayoutFromHtml(slide('标题').replace('1280px', '1279px')), /1280.*720.*1279/);
  await assert.rejects(extractSlideLayoutFromHtml(slide('<div data-pptx-slide>第二张</div>')), /exactly one slide/i);
});

test('rejects unsupported elements, active attributes, and unknown declarative elements', browserTest, async () => {
  for (const [content, expected] of [
    ['<script>document.querySelector("main").remove()</script>', /unsupported.*script/i],
    ['<p onclick="this.remove()">标题</p>', /unsupported.*onclick/i],
    ['<canvas style="width:200px;height:40px"></canvas>', /unsupported.*canvas/i],
    ['<svg data-pptx-icon="sparkles"></svg>', /unsupported.*svg/i],
    ['<div style="background:linear-gradient(red,blue);height:60px"></div>', /unsupported.*background-image/i],
    ['<div>Title <div>Subtitle</div></div>', /unsupported mixed text/i],
    ['<div data-pptx-shape="star" style="width:60px;height:40px"></div>', /data-pptx-shape.*star/i],
    ['<div data-pptx-chart="pie" style="width:60px;height:40px"></div>', /data-pptx-chart.*pie/i],
    ['<i data-pptx-icon="missing" style="display:block;width:40px;height:40px"></i>', /unknown.*icon.*missing/i],
  ] as const) {
    await assert.rejects(extractSlideLayoutFromHtml(slide(content)), expected);
  }
});

test('blocks stylesheet loads and rejects external image elements', browserTest, async t => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.setHeader('Content-Type', 'text/css');
    response.end('.title { color: #ff0000 }');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const asset = `http://127.0.0.1:${address.port}/asset`;
  const layout = await extractSlideLayoutFromHtml(slide(
    '<h1 class="title">标题</h1>',
    `<style>@import "${asset}"; .title { color: #123456 }</style>`,
  ));
  assert.equal(layout.elements.find(el => el.kind === 'text')?.paragraphs[0]?.runs[0]?.color, '#123456');
  await assert.rejects(extractSlideLayoutFromHtml(slide(`<img src="${asset}">`)), /unsupported.*img/i);
  assert.equal(requests, 0);
});

test('reports missing, malformed, and inconsistent chart data', browserTest, async () => {
  const chart = (kind: string, attributes = '') => slide(
    `<div data-pptx-chart="${kind}" style="width:220px;height:220px" ${attributes}></div>`,
  );
  await assert.rejects(extractSlideLayoutFromHtml(chart('doughnut')), /doughnut.*data-categories/i);
  await assert.rejects(extractSlideLayoutFromHtml(chart(
    'doughnut', `data-categories='["甲","乙"]' data-values='[100]' data-colors='["#0D9488","#0F294A"]'`,
  )), /doughnut.*one category and color per value/i);
  await assert.rejects(extractSlideLayoutFromHtml(chart(
    'doughnut', `data-categories='["甲"]' data-values='[0]' data-colors='["#0D9488"]'`,
  )), /doughnut.*positive total/i);
  await assert.rejects(extractSlideLayoutFromHtml(chart('stacked-bar', 'data-segments="[]"')), /stacked-bar.*data-segments/i);
  await assert.rejects(extractSlideLayoutFromHtml(chart('bar-chart', 'data-items="oops"')), /bar-chart.*data-items/i);
  await assert.rejects(extractSlideLayoutFromHtml(slide('<div data-pptx-chart="bar-chart"></div>')), /bar-chart/i);
});

test('rejects supplied SVG at both the layout and asset-rendering boundaries', async () => {
  const svgMarkup = '<svg xmlns="http://www.w3.org/2000/svg"/>';
  const json = JSON.stringify({ elements: [{ kind: 'cover-bg', paletteId: 'mid', svgMarkup }] });
  await assert.rejects(extractSlideLayoutFromHtml(
    `<script type="application/vnd.superppt.slide+json">${json}</script>`,
  ), /custom SVG/i);
  await assert.rejects(renderCoverBgPng('mid', svgMarkup), /custom SVG/i);
  await assert.rejects(renderCircleIconPng({ iconName: 'sparkles', svgMarkup }), /custom SVG/i);
  await assert.rejects(renderCircleIconPng({ iconName: 'sparkles', bgColor: 'invalid' }), /color/i);
  assert.equal((await sharp(await renderCircleIconPng({ iconName: 'sparkles' })).metadata()).width, 140);
  assert.equal((await sharp(await renderCoverBgPng('warm')).metadata()).width, 2560);
});

test('launches with a fresh private profile, a file URL, and Chrome sandbox defaults', {
  skip: process.platform === 'win32',
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'superppt chrome launcher '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const launcher = join(dir, 'chrome');
  await writeFile(launcher, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });

  const launches = await Promise.all([
    dumpChromeDom('<!doctype html>', launcher),
    dumpChromeDom('<!doctype html>', launcher),
  ]);
  const profiles = [];
  for (const launch of launches) {
    const args = launch.trim().split('\n');
    const profile = args.find(arg => arg.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);
    assert.ok(profile);
    profiles.push(profile);
    assert.equal(fileURLToPath(args.at(-1)!), join(profile, '..', 'slide.html'));
    assert.ok(!args.some(arg => /^--(?:no-sandbox|disable-(?:setuid|gpu)-sandbox)(?:=|$)/.test(arg)));
    await assert.rejects(stat(join(profile, '..')), { code: 'ENOENT' });
  }
  assert.notEqual(profiles[0], profiles[1]);
});

test('screenshots trusted rendered HTML using the explicit Chrome file URL', browserTest, async t => {
  const png = await screenshotHtml(
    '<style>body{margin:0;background:#123456}.stripe{position:absolute;inset:716px 0 0;background:#abcdef}</style><h1>Preview</h1><div class="stripe"></div>',
    { chromePath: pathToFileURL(chromePath!).href },
  );
  const { info, data } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [1280, 720]);
  assert.deepEqual([...data.subarray(0, 3)], [0x12, 0x34, 0x56]);
  assert.deepEqual([...data.subarray(-3)], [0xab, 0xcd, 0xef]);
  const dir = await mkdtemp(join(tmpdir(), 'superppt chrome path '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await assert.rejects(screenshotHtml('<p>Preview</p>', { chromePath: join(dir, 'missing') }), /Chrome executable/i);
});
