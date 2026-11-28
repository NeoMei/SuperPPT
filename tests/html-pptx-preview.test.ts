import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import JSZip from 'jszip';
import sharp from 'sharp';
import { resolvePresentationConstructor } from '../src/deck/presentation-service.js';
import { verifyPptx } from '../src/html-deck/verify-pptx.js';

const Presentation = resolvePresentationConstructor(createRequire(import.meta.url)('pptxgenjs'));

function widePresentation() {
  const pptx = new Presentation();
  pptx.layout = 'LAYOUT_WIDE';
  return pptx;
}

async function writeFixture(t: TestContext, pptx: ReturnType<typeof widePresentation>) {
  const directory = await mkdtemp(join(tmpdir(), 'superppt-native-preview-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'preview.pptx');
  await pptx.writeFile({ fileName: path, compression: true });
  return path;
}

async function rewriteFixture(path: string, edit: (zip: JSZip) => Promise<void>) {
  const zip = await JSZip.loadAsync(await readFile(path));
  await edit(zip);
  await writeFile(path, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}

async function updatePart(zip: JSZip, part: string, edit: (xml: string) => string) {
  zip.file(part, edit(await zip.file(part)!.async('string')));
}

function addDoughnut(pptx: ReturnType<typeof widePresentation>, slide: ReturnType<typeof pptx.addSlide>, x: number) {
  slide.addChart(pptx.ChartType.doughnut, [{
    name: 'Series', labels: ['<QA & 完成>', 'Zero', 'Pending'], values: [75, 0, 25],
  }], {
    x, y: 1, w: 2, h: 2, showLegend: false, chartColors: ['0D9488', 'FFFFFF', '0F294A'],
    holeSize: 70, firstSliceAng: 20, dataBorder: { pt: 2, color: 'FFFFFF' },
  });
}

async function keepOnlyChartCache(zip: JSZip) {
  // A cache-only chart is still previewable under the shared reader's workbook policy.
  zip.remove('ppt/embeddings');
  zip.remove('ppt/charts/_rels');
  const chart = Object.keys(zip.files).find(part => /^ppt\/charts\/chart\d+\.xml$/.test(part));
  assert.ok(chart);
  await updatePart(zip, chart, xml => xml.replace(/<c:externalData\b[^>]*>[\s\S]*?<\/c:externalData>/, ''));
}

test('native preview paints images, tables, charts, and foreground text in shape-tree order', async t => {
  const pptx = widePresentation();
  const slide = pptx.addSlide();
  slide.background = { color: 'F7F9FC' };
  slide.addShape(pptx.ShapeType.roundRect, {
    x: 1, y: 1, w: 6, h: 3, objectName: 'Card', fill: { color: 'E2E8F0' }, line: { type: 'none' },
  });
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } }).png().toBuffer();
  slide.addImage({ x: 1, y: 1, w: 1, h: 1, data: `data:image/png;base64,${png.toString('base64')}` });
  slide.addTable([
    [{ text: '合并 <QA & 数据>', options: { colspan: 2, fill: { color: 'F0FDFA' } } }],
    [{ text: '甲', options: { rowspan: 2 } }, { text: '乙' }],
    [{ text: '丙' }],
  ], { x: 1, y: 1, w: 2.5, colW: [1, 1.5], rowH: [0.4, 0.5, 0.6] });
  addDoughnut(pptx, slide, 3);
  slide.addText('75% <QA & 完成>', {
    x: 3, y: 1.6, w: 2.5, h: 0.6, italic: true, fontFace: 'PingFang SC', margin: 0,
  });

  const path = await writeFixture(t, pptx);
  const { slidesHtml, errors } = await verifyPptx(path);
  assert.deepEqual(errors, []);
  assert.equal(slidesHtml.length, 1);

  const html = slidesHtml[0]!;
  const layerOffsets = ['background:#E2E8F0', '<img ', '<table ', '<svg ', '75% &lt;QA &amp; 完成&gt;']
    .map(layer => html.indexOf(layer));
  assert.ok(layerOffsets.every((offset, index) => offset >= 0 && (index === 0 || offset > layerOffsets[index - 1]!)));
  assert.match(html, /<td[^>]*colspan="2"[^>]*background:#F0FDFA/);
  assert.match(html, /<td[^>]*rowspan="2"/);
  assert.match(html, /合并 &lt;QA &amp; 数据&gt;/);
  assert.match(html, /width:96\.00px/);
  assert.match(html, /stroke="#0D9488"[^>]*stroke-dasharray="75 100"[^>]*rotate\(-70 50 50\)/);
  assert.match(html, /stroke="#0F294A"[^>]*stroke-dasharray="25 100"[^>]*stroke-dashoffset="-75"/);
  assert.match(html, /r="37\.4"[^>]*stroke-width="13\.2"/);
  assert.match(html, /<title>&lt;QA &amp; 完成&gt;: 75<\/title>/);
  assert.doesNotMatch(html, /<title>Zero/);
  assert.match(html, /font-style:italic/);
  assert.match(html, /font-family:'PingFang SC'/);
  assert.doesNotMatch(html, /<QA/);
});

test('native preview renders all four arrow presets as polygons', async t => {
  const pptx = widePresentation();
  const slide = pptx.addSlide();
  for (const [i, preset] of ['rightArrow', 'upArrow', 'downArrow', 'leftArrow'].entries()) {
    slide.addShape(pptx.ShapeType[preset as 'rightArrow' | 'upArrow' | 'downArrow' | 'leftArrow'], {
      x: i + 1, y: 1, w: 1, h: 1, objectName: preset, fill: { color: 'AA5500' }, line: { type: 'none' },
    });
  }
  const { slidesHtml, errors, warnings } = await verifyPptx(await writeFixture(t, pptx));
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
  assert.equal([...slidesHtml[0]!.matchAll(/<polygon points="([^"]+)" fill="#AA5500"/g)]
    .map(match => match[1]).filter((points, index, all) => all.indexOf(points) === index).length, 4);
});

test('reports table and chart bounds and identifies overflowing text by object', async t => {
  const pptx = widePresentation();
  const slide = pptx.addSlide();
  slide.addTable([[{ text: '短表格' }]], { x: 12.8, y: 6, w: 0.2, colW: [1.2], rowH: [0.6] });
  addDoughnut(pptx, slide, 12);
  slide.addText('这段中文说明文字明显超过文本框的可用高度', {
    x: 1, y: 1, w: 1.2, h: 0.2, objectName: 'QA title', fontSize: 18, margin: 0,
  });

  const path = await writeFixture(t, pptx);
  const { errors, warnings } = await verifyPptx(path);
  assert.ok(errors.some(error => /P1 table.*grid out of bounds/.test(error)), errors.join('\n'));
  assert.ok(errors.some(error => /P1 chart.*out of bounds/.test(error)), errors.join('\n'));
  assert.ok(warnings.some(warning =>
    /P1.*QA title.*potential overflow.*estimated.*available.*这段中文说明文字/.test(warning)), warnings.join('\n'));
});

test('ignores external chart targets and escapes decoded XML strings in trusted preview fragments', async t => {
  const pptx = widePresentation();
  const slide = pptx.addSlide();
  addDoughnut(pptx, slide, 1);
  slide.addText('replace me', { x: 1, y: 1, w: 6, h: 1, fontFace: 'Arial' });
  const path = await writeFixture(t, pptx);
  await rewriteFixture(path, async zip => {
    await keepOnlyChartCache(zip);
    await updatePart(zip, 'ppt/slides/_rels/slide1.xml.rels', xml => xml.replace(
      /Target="\/ppt\/charts\/chart\d+\.xml"/, 'Target="https://preview.invalid/chart.xml" TargetMode="External"',
    ));
    await updatePart(zip, 'ppt/slides/slide1.xml', xml => xml
      .replace('replace me', '&#60;img src=x onerror=alert(1)&#62; &amp; &#x4E2D;')
      .replace(/(<a:latin typeface=")[^"]*/, '$1x&apos;;background:url(https://preview.invalid/font)'));
  });

  const { errors, warnings, slidesHtml } = await verifyPptx(path);
  const html = slidesHtml[0]!;
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt; &amp; 中/);
  assert.doesNotMatch(html, /<img|<svg|https:\/\/preview\.invalid/);
  assert.ok(errors.some(error => /P1 chart.*external.*rId/i.test(error)), errors.join('\n'));
  assert.deepEqual(warnings, []);
});


test('missing parts, unsupported shapes, and empty doughnut caches fail verification', async t => {
  const pptx = widePresentation();
  const slide = pptx.addSlide();
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } }).png().toBuffer();
  slide.addImage({ x: 1, y: 1, w: 1, h: 1, data: 'data:image/png;base64,' + png.toString('base64') });
  slide.addShape(pptx.ShapeType.triangle, { x: 2, y: 1, w: 1, h: 1, objectName: 'Unsupported triangle' });
  slide.addChart(pptx.ChartType.doughnut, [{
    name: 'Empty series', labels: ['One', 'Two'], values: [0, 0],
  }], { x: 3, y: 1, w: 2, h: 2 });
  addDoughnut(pptx, slide, 6);

  const path = await writeFixture(t, pptx);
  await rewriteFixture(path, async zip => {
    await keepOnlyChartCache(zip);
    zip.remove('ppt/media');
    const parts = Object.keys(zip.files).filter(part => /^ppt\/charts\/chart\d+\.xml$/.test(part));
    assert.equal(parts.length, 2);
    zip.remove(parts[1]!);
  });
  const { errors, warnings } = await verifyPptx(path);
  assert.ok(errors.some(error => /P1 picture.*missing image part/.test(error)), errors.join('\n'));
  assert.ok(errors.some(error => /P1 shape.*Unsupported triangle.*unsupported shape geometry/.test(error)), errors.join('\n'));
  assert.ok(errors.some(error => /P1 chart.*no usable positive doughnut values/.test(error)), errors.join('\n'));
  assert.ok(errors.some(error => /P1 chart.*missing chart part/.test(error)), errors.join('\n'));
  assert.deepEqual(warnings, []);
});

test('returns fragments in presentation order when slide part numbers differ', async t => {
  const pptx = widePresentation();
  pptx.addSlide().addText('Part one', { x: 1, y: 1, w: 3, h: 1 });
  pptx.addSlide().addText('Part two', { x: 1, y: 1, w: 3, h: 1 });
  const path = await writeFixture(t, pptx);
  await rewriteFixture(path, zip => updatePart(zip, 'ppt/presentation.xml', xml => {
    const ids = xml.match(/<p:sldId\b[^>]*\/>/g);
    assert.equal(ids?.length, 2);
    return xml.replace(/<p:sldIdLst>[\s\S]*?<\/p:sldIdLst>/, '<p:sldIdLst>' + ids!.reverse().join('') + '</p:sldIdLst>');
  }));
  const { errors, slidesHtml } = await verifyPptx(path);
  assert.deepEqual(errors, []);
  assert.deepEqual(slidesHtml.map(html => /Part (one|two)/.exec(html)?.[0]), ['Part two', 'Part one']);
});
