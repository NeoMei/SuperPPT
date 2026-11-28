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

test('measures logical table columns across colspan and rowspan with unequal widths', browserTest, async () => {
  const layout = await extractSlideLayoutFromHtml(slide(`
    <table style="width:480px;border-collapse:collapse">
      <thead><tr><th colspan="3">Merged title</th></tr></thead>
      <tbody>
        <tr><th rowspan="0" style="width:96px">Group</th><td colspan="2">Combined</td></tr>
        <tr><td style="width:144px">Second column</td><td style="width:240px">Third column</td></tr>
      </tbody>
      <tbody><tr><td colspan="2">New group</td><td>Third column</td></tr></tbody>
    </table>
  `, '<style>td,th{padding:0}</style>'));
  const table = layout.elements.find(el => el.kind === 'table');
  assert.ok(table);
  assert.equal(table.colWidthsIn.length, 3);
  for (const [index, width] of [1, 1.5, 2.5].entries()) {
    assert.ok(Math.abs(table.colWidthsIn[index]! - width) < 0.001, JSON.stringify(table.colWidthsIn));
  }
  assert.deepEqual(table.rows.map(row => row.map(cell => [cell.colSpan ?? 1, cell.rowSpan ?? 1])), [
    [[3, 1]],
    [[1, 2], [2, 1]],
    [[1, 1], [1, 1]],
    [[2, 1], [1, 1]],
  ]);
});

test('preserves row and column flex alignment on both text axes', browserTest, async () => {
  const layout = await extractSlideLayoutFromHtml(slide(`
    <div style="display:flex;justify-content:center;align-items:center">Row center</div>
    <div style="display:flex;justify-content:flex-end;align-items:end">Row end</div>
    <div style="display:flex;flex-direction:column;align-items:center;justify-content:center">Column center</div>
    <div style="display:flex;flex-direction:column;align-items:end;justify-content:flex-end">Column end</div>
    <div style="display:flex;flex-direction:row-reverse;justify-content:flex-start">Reverse row</div>
    <div style="display:flex;flex-direction:column;direction:rtl;align-items:end">RTL column end</div>
    <div style="text-align:right">Ordinary text</div>
  `));
  assert.deepEqual(layout.elements.filter(el => el.kind === 'text').map(el => [
    el.paragraphs[0]?.runs[0]?.text, el.paragraphs[0]?.align, el.valign,
  ]), [
    ['Row center', 'center', 'middle'],
    ['Row end', 'right', 'bottom'],
    ['Column center', 'center', 'middle'],
    ['Column end', 'right', 'bottom'],
    ['Reverse row', 'right', 'top'],
    ['RTL column end', 'left', 'top'],
    ['Ordinary text', 'right', 'top'],
  ]);
});

test('preserves CSS whitespace, explicit line breaks, and inline text styles', browserTest, async () => {
  const layout = await extractSlideLayoutFromHtml(slide(`
    <div style="white-space:pre-wrap;text-align:center">  First <strong> bold  line
  still</strong>  same line<br><br>Last  line</div>
    <pre style="text-align:right">A\t B
 C</pre>
    <div style="white-space:pre-line"> First   <em> emphasized </em>  text
   Next     line </div>
    <div style="white-space:normal"> First   <strong> bold </strong>   line </div>
  `));
  const texts = layout.elements.filter(el => el.kind === 'text');
  assert.deepEqual(texts.map(el => el.paragraphs[0]?.runs.map(run => run.text).join('')), [
    '  First  bold  line\n  still  same line\n\nLast  line',
    'A\t B\n C',
    'First emphasized text\nNext line',
    'First bold line',
  ]);
  const [preWrap, pre, preLine] = texts;
  assert.deepEqual(texts.map(el => el.wordWrap), [true, false, true, true]);
  assert.ok(preWrap!.paragraphs.every(para => para.align === 'center'));
  assert.ok(pre!.paragraphs.every(para => para.align === 'right'));
  assert.ok(preWrap!.paragraphs[0]!.runs.some(run => run.text === ' bold  line\n  still' && run.bold));
  assert.ok(preLine!.paragraphs[0]!.runs.some(run => run.text.trim() === 'emphasized' && run.italic));
});

test('rejects explicit z-index and CSS stacking contexts on visible slide elements', browserTest, async () => {
  await assert.rejects(extractSlideLayoutFromHtml(slide(`
    <h1 class="foreground">Title</h1>
    <div style="position:absolute;inset:0;background:white">Covering card</div>
  `, '<style>.foreground{position:absolute;z-index:2}</style>')), /unsupported CSS.*z-index.*h1/i);
  await assert.rejects(extractSlideLayoutFromHtml(slide(`
    <div style="transform:translateX(10px)"><h1>Title</h1></div>
  `)), /unsupported CSS.*stacking.*transform/i);
  await assert.rejects(extractSlideLayoutFromHtml(slide(`
    <table><tr style="isolation:isolate"><td>Cell</td></tr></table>
  `)), /unsupported CSS.*stacking.*isolation/i);
  const layout = await extractSlideLayoutFromHtml(slide('<div style="position:relative;z-index:auto">Visible</div>'));
  assert.equal(layout.elements[0]?.kind, 'text');
});

test('rejects nested clipping before exporting content hidden by a card', browserTest, async () => {
  for (const overflow of ['hidden', 'clip']) {
    const card = `<section style="position:relative;height:30px;overflow:${overflow}">
      <p style="position:absolute;top:48px">Clipped text</p></section>`;
    await assert.rejects(extractSlideLayoutFromHtml(slide(card)), /unsupported.*overflow.*section/i);
  }
});

test('rejects partially transparent paint colors before they can become opaque', browserTest, async () => {
  await assert.rejects(extractSlideLayoutFromHtml(slide(
    '<div style="background:rgba(255,255,255,.1);color:#fff">Readable on a dark slide</div>',
  )), /unsupported translucent CSS color/i);
});

test('inherits native table fills from row, section, and table styles', browserTest, async () => {
  const layout = await extractSlideLayoutFromHtml(slide(`
    <table style="width:400px;background:#eff6ff">
      <thead style="background:#0f294a"><tr><th style="color:white">Heading</th><th style="background:#fff;color:#0f294a">Override</th></tr></thead>
      <tbody><tr style="background:#f0fdfa"><td>One</td><td>Two</td></tr><tr><td>Three</td><td>Four</td></tr></tbody>
    </table>
  `));
  const table = layout.elements.find(element => element.kind === 'table');
  assert.deepEqual(table?.rows.map(row => row.map(cell => cell.fillColor)), [
    ['#0F294A', '#FFFFFF'], ['#F0FDFA', '#F0FDFA'], ['#EFF6FF', '#EFF6FF'],
  ]);
});

test('keeps explicitly visible descendants of visibility-hidden block and inline elements', browserTest, async () => {
  const layout = await extractSlideLayoutFromHtml(slide(`
    <div style="visibility:hidden"><p style="visibility:visible">Visible block</p><p>Hidden block</p></div>
    <p>Start <span style="visibility:hidden">Hidden <strong style="visibility:visible">visible inline</strong></span></p>
    <div style="display:none"><p style="visibility:visible">Display suppressed</p></div>
  `));
  const text = layout.elements.flatMap(element => element.kind === 'text'
    ? element.paragraphs.map(paragraph => paragraph.runs.map(run => run.text).join('')) : []);
  assert.deepEqual(text, ['Visible block', 'Start visible inline']);
});

test('keeps a bottom-only divider as a native shape and nested table text as separate paragraphs', browserTest, async () => {
  const layout = await extractSlideLayoutFromHtml(slide(`
    <div style="width:400px;height:0;border-bottom:2px solid #0d9488"></div>
    <table style="width:400px"><tr><td><div><p>First</p><p>Second</p></div></td></tr></table>
  `));
  const divider = layout.elements.find(element => element.kind === 'rect');
  assert.equal(divider?.fillColor, '#0D9488');
  assert.ok(Math.abs((divider?.wIn ?? 0) * 96 - 400) < 0.01);
  assert.ok(Math.abs((divider?.hIn ?? 0) * 96 - 2) < 0.01);
  const table = layout.elements.find(element => element.kind === 'table');
  assert.deepEqual(table?.rows[0]?.[0]?.paragraphs.map(paragraph => paragraph.runs.map(run => run.text).join('')), ['First', 'Second']);
});

test('rejects semantic styling outside the professional HTML format', browserTest, async () => {
  await assert.rejects(extractSlideLayoutFromHtml(slide(
    '<p>Price <span style="text-decoration:line-through"><b>100</b></span></p>',
  )), /unsupported.*text-decoration/i);
  await assert.rejects(extractSlideLayoutFromHtml(slide(
    '<div dir="rtl"><table><tr><td>A</td><td>B</td></tr></table></div>',
  )), /unsupported.*rtl.*table/i);
});

test('reports unsupported painted rich text runs instead of dropping their backgrounds', browserTest, async () => {
  await assert.rejects(extractSlideLayoutFromHtml(slide(
    '<p>Before <span style="background:#0f294a;color:white">Important</span> after</p>',
  )), /unsupported painted text descendant/i);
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
