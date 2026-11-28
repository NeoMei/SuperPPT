import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import test, { type TestContext } from 'node:test';
import JSZip from 'jszip';
import PptxGenJS from 'pptxgenjs';
import { resolvePresentationConstructor } from '../src/deck/presentation-service.js';
import { loadBoundedPptxArchive } from '../src/deck-revisions/archive.js';
import { spliceTaskSlide } from '../src/deck-revisions/task-splice.js';

const targetPart = 'ppt/slides/slide2.xml';
const worksheetPart = 'xl/worksheets/sheet1.xml';
const contentTypesPart = '[Content_Types].xml';
const workbookMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const chartMime = 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml';
const Presentation = resolvePresentationConstructor(PptxGenJS);
type Slide = ReturnType<InstanceType<typeof Presentation>['addSlide']>;

function addChart(pptx: InstanceType<typeof Presentation>, slide: Slide, name: string) {
  slide.addChart(pptx.ChartType.doughnut, [{ name, labels: ['Automation', 'Review'], values: [80, 20] }], {
    x: 1, y: 1, w: 5, h: 3,
  });
}

async function chartDonor() {
  const pptx = new Presentation();
  pptx.layout = 'LAYOUT_WIDE';
  const slide = pptx.addSlide();
  slide.background = { color: 'E6EFF9' };
  slide.addText('Regenerated slide', { x: 1, y: 0.3, w: 5, h: 0.5 });
  addChart(pptx, slide, 'New series');
  const zip = await JSZip.loadAsync(await pptx.write({ outputType: 'nodebuffer' }));
  const chartPart = Object.keys(zip.files).find((part) => /^ppt\/charts\/chart\d+\.xml$/.test(part));
  const workbookPart = Object.keys(zip.files).find((part) => /^ppt\/embeddings\/Microsoft_Excel_Worksheet\d+\.xlsx$/.test(part));
  assert.ok(chartPart && workbookPart);
  const chartRels = `ppt/charts/_rels/${posix.basename(chartPart)}.rels`;
  return { zip, chartPart, chartRels, workbookPart };
}

async function spliceFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'superppt-chart-splice-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pptx = new Presentation();
  pptx.layout = 'LAYOUT_WIDE';
  addChart(pptx, pptx.addSlide(), 'Existing series');
  const targetSlide = pptx.addSlide();
  targetSlide.background = { color: 'FFECDA' };
  targetSlide.addText('Previous slide', { x: 1, y: 1, w: 5, h: 1 });
  pptx.addSlide().addText('Untouched slide', { x: 1, y: 1, w: 5, h: 1 });
  const original = await JSZip.loadAsync(await pptx.write({ outputType: 'nodebuffer' }));
  const identity = '<p:extLst><p:ext uri="{BB962C8B-B14F-4D97-AF65-F5344CB8AC3E}"><p14:creationId xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" val="123456789"/></p:ext></p:extLst>';
  original.file(targetPart, (await original.file(targetPart)!.async('string')).replace('</p:cSld>', identity + '</p:cSld>'));
  const candidate = join(root, 'candidate.pptx');
  const donorPath = join(root, 'donor.pptx');
  const originalBytes = await original.generateAsync({ type: 'nodebuffer' });
  await writeFile(candidate, originalBytes);
  return { candidate, donorPath, original, originalBytes, identity };
}

test('professional slide splice preserves slide identity and all unrelated parts, and imports an editable chart', async (t) => {
  const { candidate, donorPath, original, identity } = await spliceFixture(t);
  const { zip: donor, chartPart, workbookPart } = await chartDonor();
  await writeFile(donorPath, await donor.generateAsync({ type: 'nodebuffer' }));

  await spliceTaskSlide(candidate, targetPart, donorPath, { professionalHtml: true });

  const result = await loadBoundedPptxArchive(await readFile(candidate));
  const targetRels = 'ppt/slides/_rels/slide2.xml.rels';
  for (const entry of Object.values(original.files)) {
    if (entry.dir || [targetPart, targetRels, contentTypesPart].includes(entry.name)) continue;
    assert.deepEqual(await result.file(entry.name)?.async('nodebuffer'), await entry.async('nodebuffer'), entry.name);
  }
  const slideXml = await result.file(targetPart)!.async('string');
  assert.ok(slideXml.includes(identity));
  assert.match(slideXml, /<p:cSld name="Slide 2">/);
  assert.match(slideXml, /<p:bg\b[^>]*>[\s\S]*?val="E6EFF9"[\s\S]*?<\/p:bg><p:spTree\b/);
  assert.match(slideXml, /Regenerated slide/);
  assert.doesNotMatch(slideXml, /Previous slide|FFECDA/);
  const chartId = /<c:chart r:id="([^"]+)"/.exec(slideXml)?.[1];
  assert.ok(chartId);
  const relations = await result.file(targetRels)!.async('string');
  const chartTarget = new RegExp(`<Relationship[^>]+Id="${chartId}"[^>]+/chart" Target="([^"]+)"`).exec(relations)?.[1];
  assert.ok(chartTarget);
  const importedChart = posix.normalize(posix.join('ppt/slides', chartTarget));
  assert.notEqual(importedChart, chartPart);
  assert.match(await result.file(importedChart)!.async('string'), /<c:doughnutChart>[\s\S]*?New series[\s\S]*?<c:externalData r:id="rId1"/);
  const importedRels = await result.file(`ppt/charts/_rels/${posix.basename(importedChart)}.rels`)!.async('string');
  const workbookTarget = /Id="rId1"[^>]+\/package" Target="([^"]+)"/.exec(importedRels)?.[1];
  assert.ok(workbookTarget);
  const importedWorkbook = posix.normalize(posix.join('ppt/charts', workbookTarget));
  assert.notEqual(importedWorkbook, workbookPart);
  const workbookBytes = await result.file(importedWorkbook)!.async('nodebuffer');
  assert.deepEqual(workbookBytes, await donor.file(workbookPart)!.async('nodebuffer'));
  const workbook = await JSZip.loadAsync(workbookBytes);
  assert.match(await workbook.file(worksheetPart)!.async('string'), /<v>80<\/v>/);
  assert.match(await workbook.file('xl/sharedStrings.xml')!.async('string'), /New series/);
  const contentTypes = await result.file(contentTypesPart)!.async('string');
  assert.ok(contentTypes.includes(`PartName="/${importedChart}" ContentType="${chartMime}"`));
  assert.ok(contentTypes.includes(`PartName="/${importedWorkbook}" ContentType="${workbookMime}"`));
});

test('the default splice still rejects native charts without writing the candidate', async (t) => {
  const { candidate, donorPath, originalBytes } = await spliceFixture(t);
  const { zip: donor } = await chartDonor();
  await writeFile(donorPath, await donor.generateAsync({ type: 'nodebuffer' }));
  await assert.rejects(spliceTaskSlide(candidate, targetPart, donorPath), /unsupported donor shape relationship/);
  assert.deepEqual(await readFile(candidate), originalBytes);
});

test('professional mode still rejects unsupported shape relationships without writing the candidate', async (t) => {
  const { candidate, donorPath, originalBytes } = await spliceFixture(t);
  const { zip: donor } = await chartDonor();
  const slide = 'ppt/slides/slide1.xml';
  const xml = await donor.file(slide)!.async('string');
  donor.file(slide, xml.replace('</p:spTree>', '<a:hlinkClick r:id="rId100"/></p:spTree>'));
  await writeFile(donorPath, await donor.generateAsync({ type: 'nodebuffer' }));
  await assert.rejects(spliceTaskSlide(candidate, targetPart, donorPath, { professionalHtml: true }), /unsupported donor shape relationship/);
  assert.deepEqual(await readFile(candidate), originalBytes);
});

test('professional mode removes the previous explicit background when the donor inherits one', async (t) => {
  const { candidate, donorPath, identity } = await spliceFixture(t);
  const pptx = new Presentation();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.addSlide().addText('Inherits background', { x: 1, y: 1, w: 5, h: 1 });
  await writeFile(donorPath, await pptx.write({ outputType: 'nodebuffer' }) as Buffer);
  await spliceTaskSlide(candidate, targetPart, donorPath, { professionalHtml: true });
  const result = await loadBoundedPptxArchive(await readFile(candidate));
  const xml = await result.file(targetPart)!.async('string');
  assert.match(xml, /Inherits background/);
  assert.doesNotMatch(xml, /<p:bg\b/);
  assert.ok(xml.includes(identity));
});

test('the shared archive reader accepts generated chart workbooks and rejects unlinked or active variants', async (t) => {
  const { zip: donor, chartPart, chartRels, workbookPart } = await chartDonor();
  const bytes = await donor.generateAsync({ type: 'nodebuffer' });
  assert.ok((await loadBoundedPptxArchive(bytes)).file(workbookPart));

  const cases: Array<[string, (zip: JSZip) => void | Promise<void>]> = [
    ['orphaned workbook', (zip) => { zip.remove(chartRels); }],
    ['chart not linked to a slide', (zip) => { zip.remove('ppt/slides/_rels/slide1.xml.rels'); }],
    ['workbook relationship not used by chart', async (zip) => {
      const xml = await zip.file(chartPart)!.async('string');
      zip.file(chartPart, xml.replace('<c:externalData r:id="rId1">', '<c:externalData r:id="rId100">'));
    }],
    ['invalid workbook link path', async (zip) => {
      const rels = await zip.file(chartRels)!.async('string');
      zip.file(chartRels, rels.replace('../embeddings/', '../charts/../embeddings/'));
    }],
    ['external chart data', async (zip) => {
      const rels = await zip.file(chartRels)!.async('string');
      zip.file(chartRels, rels.replace(' Target=', ' TargetMode="External" Target='));
    }],
    ['workbook linked directly from slide as OLE', async (zip) => {
      const slideRels = 'ppt/slides/_rels/slide1.xml.rels';
      const rels = await zip.file(slideRels)!.async('string');
      const relation = `<Relationship Id="rId100" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject" Target="../embeddings/${posix.basename(workbookPart)}"/>`;
      zip.file(slideRels, rels.replace('</Relationships>', relation + '</Relationships>'));
    }],
    ['formula cell', (zip) => mutateWorkbook(zip, workbookPart, async (workbook) => {
      const xml = await workbook.file(worksheetPart)!.async('string');
      workbook.file(worksheetPart, xml.replace('<v>80</v>', '<f>1+1</f><v>2</v>'));
    })],
    ['workbook external relationship', (zip) => mutateWorkbook(zip, workbookPart, async (workbook) => {
      const rels = 'xl/_rels/workbook.xml.rels';
      const xml = await workbook.file(rels)!.async('string');
      workbook.file(rels, xml.replace(' Target="styles.xml"', ' Target="styles.xml" TargetMode="External"'));
    })],
    ['macro content type', (zip) => mutateWorkbook(zip, workbookPart, async (workbook) => {
      const xml = await workbook.file(contentTypesPart)!.async('string');
      workbook.file(contentTypesPart, xml.replace('spreadsheetml.sheet.main+xml', 'excel.sheet.macroEnabled.main+xml'));
    })],
    ['embedded object', (zip) => mutateWorkbook(zip, workbookPart, (workbook) => { workbook.file('xl/embeddings/oleObject1.bin', 'fixture'); })],
    ['oversized worksheet', (zip) => mutateWorkbook(zip, workbookPart, (workbook) => { workbook.file(worksheetPart, ' '.repeat(9 * 1024 * 1024)); })],
    ['non-workbook bytes', (zip) => { zip.file(workbookPart, 'fixture'); }],
  ];
  for (const [name, mutate] of cases) {
    await t.test(name, async () => {
      const zip = await JSZip.loadAsync(bytes);
      await mutate(zip);
      await assert.rejects(loadBoundedPptxArchive(await zip.generateAsync({ type: 'nodebuffer' })), /active content/i);
    });
  }
});

async function mutateWorkbook(zip: JSZip, workbookPart: string, mutate: (workbook: JSZip) => void | Promise<void>) {
  const workbook = await JSZip.loadAsync(await zip.file(workbookPart)!.async('nodebuffer'));
  await mutate(workbook);
  zip.file(workbookPart, await workbook.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}
