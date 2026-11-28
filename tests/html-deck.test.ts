import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildAndVerifyHtmlSlide,
  buildPptxFromHtmlSlides,
  buildPptxFromSlideLayouts,
  computeNormalizedRoundRectAdj,
  EXACT_SLIDE_HEIGHT_EMU,
  EXACT_SLIDE_WIDTH_EMU,
  findChromeExecutable,
  verifyPptx,
  type HtmlSlideLayout,
} from '../src/html-deck/index.js';
import { readBoundedPptxArchiveFile } from '../src/deck-revisions/archive.js';
import { readTaskRevision } from '../src/deck-revisions/task-deck.js';
import { loadBuiltInStyleCatalog } from '../src/styles/catalog.js';
import { continueTask } from '../src/workflow/continue.js';
import { decideTask } from '../src/workflow/decide.js';
import { readBatchJob, readBatchCheckpoint, renderTaskHtmlPage } from '../src/generation/task-batch.js';
import { readTask, taskPath } from '../src/project/task-store.js';
import { fixturePlan, fixtureTask } from './helpers/fast-task.js';

function makeExecutiveHtmlSlide(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { width: 1280px; height: 720px; overflow: hidden; font-family: "PingFang SC", sans-serif; background: #F7F9FC; }
  .slide { width: 1280px; height: 720px; position: relative; background: #F7F9FC; }
  .top-bar { position: absolute; left: 0; top: 0; width: 1280px; height: 6px; background: #0F294A; }
  .top-accent { position: absolute; left: 0; top: 0; width: 307px; height: 6px; background: #0D9488; }
  .pill { position: absolute; left: 58px; top: 24px; width: 150px; height: 26px; border-radius: 13px; background: #F0FDFA; border: 1px solid #99F6E4; color: #0F766E; font-size: 13px; font-weight: 700; display: flex; align-items: center; justify-content: center; }
  h1 { position: absolute; left: 58px; top: 58px; width: 1100px; height: 42px; font-size: 28px; font-weight: 700; color: #0F294A; }
  .card { position: absolute; left: 58px; top: 130px; width: 560px; height: 420px; border-radius: 10px; background: #FFFFFF; border: 1px solid #E2E8F0; box-shadow: 0 3px 10px rgba(15,23,42,0.08); }
  .card-accent { position: absolute; left: 72px; top: 140px; width: 532px; height: 6px; border-radius: 3px; background: #0D9488; }
  .card-icon { position: absolute; left: 82px; top: 164px; width: 42px; height: 42px; }
  .card-body { position: absolute; left: 138px; top: 164px; width: 456px; height: 320px; font-size: 16px; line-height: 1.4; color: #1E293B; }
  .doughnut { position: absolute; left: 680px; top: 160px; width: 220px; height: 220px; }
  .stacked { position: absolute; left: 680px; top: 430px; width: 520px; height: 44px; }
  .banner { position: absolute; left: 58px; top: 610px; width: 1164px; height: 48px; border-radius: 9px; background: #0F294A; color: #FFFFFF; font-size: 15px; font-weight: 700; padding: 0 20px; display: flex; align-items: center; }
</style>
</head>
<body>
  <div class="slide" data-pptx-slide>
    <div class="top-bar"></div>
    <div class="top-accent"></div>
    <div class="pill">战略洞察</div>
    <h1>${title}</h1>
    <div class="card"></div>
    <div class="card-accent"></div>
    <i class="card-icon" data-pptx-icon="sparkles"></i>
    <div class="card-body">${body}</div>
    <div class="doughnut" data-pptx-chart="doughnut" data-categories='["AI自动","人工复核"]' data-values='[80,20]' data-colors='["#0D9488","#0F294A"]' data-hole-size="62" data-center-big="80%" data-center-sub="自动化率"></div>
    <div class="stacked" data-pptx-chart="stacked-bar" data-segments='[{"ratio":0.7,"label":"70% 自动化","color":"#0D9488"},{"ratio":0.3,"label":"30% 专家复核","color":"#0F294A"}]'></div>
    <div class="banner">核心结论：原生 OOXML 矢量可编辑，图表与卡片零畸变。</div>
  </div>
</body>
</html>`;
}

function makeEmbeddedIrHtmlSlide(title: string, body: string): string {
  const layout: HtmlSlideLayout = {
    id: 'embedded-1',
    backgroundColor: '#F7F9FC',
    fontName: 'PingFang SC',
    elements: [
      { kind: 'rect', xIn: 0, yIn: 0, wIn: 13.333, hIn: 0.06, fillColor: '#0F294A', borderColor: null, borderPt: 0, rounded: false, radiusIn: 0, shadow: false },
      { kind: 'rect', xIn: 0.6, yIn: 1.3, wIn: 5.8, hIn: 4.5, fillColor: '#FFFFFF', borderColor: '#E2E8F0', borderPt: 1, rounded: true, radiusIn: 0.08, shadow: true },
      { kind: 'rect', xIn: 0.74, yIn: 1.39, wIn: 5.52, hIn: 0.055, fillColor: '#0D9488', borderColor: null, borderPt: 0, rounded: true, radiusIn: 0.025, shadow: false },
      { kind: 'icon', xIn: 0.85, yIn: 1.65, sizeIn: 0.44, iconName: 'sparkles' },
      {
        kind: 'text',
        xIn: 0.6, yIn: 0.55, wIn: 11.4, hIn: 0.45,
        paragraphs: [{ runs: [{ text: title, fontSizePt: 21.5, bold: true, italic: false, color: '#0F294A' }], align: 'left', lineSpacing: 1.2, spaceAfterPt: 0 }],
        valign: 'top', marginLIn: 0, marginRIn: 0, marginTIn: 0, marginBIn: 0,
        fillColor: null, borderColor: null, borderPt: 0, rounded: false, radiusIn: 0, shadow: false, wordWrap: true,
      },
      {
        kind: 'text',
        xIn: 1.45, yIn: 1.65, wIn: 4.6, hIn: 3.6,
        paragraphs: [{ runs: [{ text: body, fontSizePt: 11.5, bold: false, italic: false, color: '#1E293B' }], align: 'left', lineSpacing: 1.3, spaceAfterPt: 4 }],
        valign: 'top', marginLIn: 0.04, marginRIn: 0.04, marginTIn: 0.02, marginBIn: 0.02,
        fillColor: null, borderColor: null, borderPt: 0, rounded: false, radiusIn: 0, shadow: false, wordWrap: true,
      },
      {
        kind: 'doughnut',
        xIn: 7.0, yIn: 1.5, wIn: 2.28, hIn: 2.28,
        categories: ['AI自动', '人工复核'],
        values: [80, 20],
        colors: ['#0D9488', '#0F294A'],
        holeSizePct: 62,
        centerBig: '80%',
        centerSub: '自动化率',
        centerBigColor: '#0F294A',
        centerSubColor: '#475569',
      },
      {
        kind: 'stacked-bar',
        xIn: 7.0, yIn: 4.2, wIn: 5.5, hIn: 0.48,
        segments: [
          { ratio: 0.7, label: '70% 自动化', color: '#0D9488', textColor: '#FFFFFF' },
          { ratio: 0.3, label: '30% 专家复核', color: '#0F294A', textColor: '#FFFFFF' },
        ],
        gapIn: 0.06, fontSizePt: 13.5, radiusIn: 0.07,
      },
      {
        kind: 'table',
        xIn: 7.0, yIn: 5.0, wIn: 5.5, hIn: 1.1,
        colWidthsIn: [1.8, 3.7],
        rowHeightsIn: [0.36, 0.37, 0.37],
        rows: [
          [
            { paragraphs: [{ runs: [{ text: '阶段', fontSizePt: 10.5, bold: true, italic: false, color: '#FFFFFF' }], align: 'left', lineSpacing: 1.2, spaceAfterPt: 0 }], fillColor: '#0F294A', borderColor: '#E2E8F0', valign: 'middle' },
            { paragraphs: [{ runs: [{ text: '核心交付', fontSizePt: 10.5, bold: true, italic: false, color: '#FFFFFF' }], align: 'left', lineSpacing: 1.2, spaceAfterPt: 0 }], fillColor: '#0F294A', borderColor: '#E2E8F0', valign: 'middle' },
          ],
          [
            { paragraphs: [{ runs: [{ text: '阶段一', fontSizePt: 10.5, bold: true, italic: false, color: '#0D9488' }], align: 'left', lineSpacing: 1.2, spaceAfterPt: 0 }], fillColor: '#F0FDFA', borderColor: '#E2E8F0', valign: 'middle' },
            { paragraphs: [{ runs: [{ text: '原生矢量骨架与校验', fontSizePt: 10.5, bold: false, italic: false, color: '#1E293B' }], align: 'left', lineSpacing: 1.2, spaceAfterPt: 0 }], fillColor: '#FFFFFF', borderColor: '#E2E8F0', valign: 'middle' },
          ],
          [
            { paragraphs: [{ runs: [{ text: '阶段二', fontSizePt: 10.5, bold: true, italic: false, color: '#0F294A' }], align: 'left', lineSpacing: 1.2, spaceAfterPt: 0 }], fillColor: '#F8FAFC', borderColor: '#E2E8F0', valign: 'middle' },
            { paragraphs: [{ runs: [{ text: '全量可编辑交付', fontSizePt: 10.5, bold: false, italic: false, color: '#1E293B' }], align: 'left', lineSpacing: 1.2, spaceAfterPt: 0 }], fillColor: '#FFFFFF', borderColor: '#E2E8F0', valign: 'middle' },
          ],
        ],
      },
    ],
  };
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><script type="application/vnd.superppt.slide+json">${JSON.stringify(layout)}</script></head><body></body></html>`;
}

test('exports measured text padding and native table cell padding and borders', { skip: !findChromeExecutable() }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'superppt-cell-padding-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outPptx = join(dir, 'table.pptx');
  const html = `<main data-pptx-slide style="width:1280px;height:720px"><table><tr>
    <td style="padding:0 4px 2px 12px">A</td><td style="padding:8px 20px 4px 0;border-bottom:2px solid #123456">B</td>
  </tr></table><p style="padding:3px 6px 9px 12px">Text</p></main>`;
  await buildPptxFromHtmlSlides([{ id: 'cells', html }], outPptx, { trustedRoot: dir });
  const archive = await readBoundedPptxArchiveFile(outPptx);
  const xml = await archive.file('ppt/slides/slide1.xml')!.async('string');
  assert.match(xml, /<a:tcPr marL="114300" marR="38100" marT="0" marB="19050"/);
  assert.match(xml, /<a:tcPr marL="0" marR="190500" marT="76200" marB="38100"/);
  const cells = [...xml.matchAll(/<a:tcPr\b[\s\S]*?<\/a:tcPr>/g)].map(match => match[0]);
  assert.equal((cells[0]!.match(/<a:noFill\/>/g) ?? []).length, 4);
  assert.equal((cells[1]!.match(/<a:noFill\/>/g) ?? []).length, 3);
  assert.match(cells[1]!, /<a:lnB w="19050"[^>]*><a:solidFill><a:srgbClr val="123456"/);
  const body = xml.match(/<a:bodyPr[^>]* lIns="(\d+)" tIns="(\d+)" rIns="(\d+)" bIns="(\d+)"/);
  assert.ok(body);
  for (const [i, px] of [12, 3, 6, 9].entries()) {
    assert.ok(Math.abs(Number(body[i + 1]) / 9525 - px) < 0.01, body[0]);
  }
});

test('HTML-to-PPTX engine enforces exact 16:9 EMU, normalized roundRect radius, CJK font triad, soft shadow, native doughnut & zero errors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'superppt-html-engine-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outPptx = join(dir, 'executive.pptx');

  const htmlSlide = makeEmbeddedIrHtmlSlide('战略升级方案', '通过原生 OOXML 引擎直接产出可编辑演示文稿，杜绝图表文字畸变。');
  await buildPptxFromHtmlSlides([{ id: 's1', html: htmlSlide }], outPptx, { trustedRoot: dir });

  const report = await verifyPptx(outPptx);
  assert.equal(report.slideCount, 1);
  assert.equal(report.slideWidthEmu, EXACT_SLIDE_WIDTH_EMU);
  assert.equal(report.slideHeightEmu, EXACT_SLIDE_HEIGHT_EMU);
  assert.equal(report.slideSizeType, 'screen16x9');
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);

  const zip = await readBoundedPptxArchiveFile(outPptx);
  const slideXml = await zip.file('ppt/slides/slide1.xml')!.async('string');
  assert.match(slideXml, /<a:latin typeface="PingFang SC"\/>/);
  assert.match(slideXml, /<a:ea typeface="PingFang SC"\/>/);
  assert.match(slideXml, /<a:cs typeface="PingFang SC"\/>/);
  assert.match(slideXml, /<a:outerShdw\b[^>]*blurRad="101600"/);
  assert.match(slideXml, new RegExp(`fmla="val ${computeNormalizedRoundRectAdj(5.8, 4.5, 0.08)}"`));
  assert.match(slideXml, /<a:tbl\b/);

  const charts = zip.file(/^ppt\/charts\/chart\d+\.xml$/);
  assert.equal(charts.length, 1);
  const chartXml = await charts[0]!.async('string');
  assert.match(chartXml, /<c:doughnutChart>/);
  assert.match(chartXml, /<c:holeSize val="62"\/>/);
});

test('verifyPptx detects out-of-bounds shapes and CJK text overflow warnings', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'superppt-html-verify-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outPptx = join(dir, 'overflow.pptx');

  await buildPptxFromSlideLayouts([{
    id: 'bad',
    backgroundColor: '#FFFFFF',
    fontName: 'PingFang SC',
    elements: [
      { kind: 'rect', xIn: 12.5, yIn: 1.0, wIn: 2.0, hIn: 1.0, fillColor: '#0F294A', borderColor: null, borderPt: 0, rounded: false, radiusIn: 0, shadow: false },
      {
        kind: 'text',
        xIn: 1.0, yIn: 1.0, wIn: 2.0, hIn: 0.35,
        paragraphs: [{ runs: [{ text: '这是一段非常长的中文说明文字用于触发垂直溢出检测告警并确保排版安全边界有效', fontSizePt: 16, bold: false, italic: false, color: '#1E293B' }], align: 'left', lineSpacing: 1.35, spaceAfterPt: 0 }],
        valign: 'top', marginLIn: 0.05, marginRIn: 0.05, marginTIn: 0.05, marginBIn: 0.05,
        fillColor: null, borderColor: null, borderPt: 0, rounded: false, radiusIn: 0, shadow: false, wordWrap: true,
      },
    ],
  }], outPptx, dir);

  const report = await verifyPptx(outPptx);
  assert.ok(report.errors.some(e => e.includes('out of bounds')), `expected out-of-bounds error, got: ${report.errors.join('; ')}`);
  assert.ok(report.warnings.some(w => w.includes('potential overflow')), `expected overflow warning, got: ${report.warnings.join('; ')}`);
});

test('Chrome CSS DOM extractor converts live HTML/CSS slide into verified native editable PPTX', { skip: !findChromeExecutable() }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'superppt-html-chrome-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pptxPath = join(dir, 'chrome-slide.pptx');
  const pngPath = join(dir, 'chrome-slide.png');

  const html = makeExecutiveHtmlSlide('高管季度复盘', '所有卡片、圆角、投影与环形图均由真实浏览器测算坐标并转为原生可编辑 OOXML。');
  const { report, previewBytes } = await buildAndVerifyHtmlSlide({
    slideId: 'chrome-1',
    html,
    pptxPath,
    previewPngPath: pngPath,
    trustedRoot: dir,
  });

  assert.equal(report.slideCount, 1);
  assert.deepEqual(report.errors, []);
  assert.ok(previewBytes.length > 1000);
});

test('retains centered text, editable paragraph breaks, and measured merged-table columns in OOXML', { skip: !findChromeExecutable() }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'superppt-html-native-layout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pptxPath = join(dir, 'layout.pptx');
  const html = `<!doctype html><main data-pptx-slide style="position:relative;width:1280px;height:720px;font-family:PingFang SC">
    <div style="display:flex;justify-content:center;align-items:center;width:220px;height:60px">居中标签</div>
    <div style="white-space:pre-wrap;width:400px;height:100px">第一行  对齐
第二行<strong>加粗</strong><br>第三行</div>
    <table style="table-layout:fixed;border-collapse:collapse;width:400px"><colgroup><col style="width:150px"><col style="width:250px"></colgroup>
      <tr><th colspan="2">合并表头</th></tr><tr><td>甲</td><td>乙</td></tr>
    </table>
  </main>`;
  await buildPptxFromHtmlSlides([{ id: 'native-layout', html }], pptxPath, { trustedRoot: dir });
  const zip = await readBoundedPptxArchiveFile(pptxPath);
  const slide = await zip.file('ppt/slides/slide1.xml')!.async('string');
  assert.match(slide, /<a:pPr[^>]*algn="ctr"[\s\S]*?<a:t>居中标签<\/a:t>/);
  assert.match(slide, /<a:t>第一行  对齐<\/a:t>[\s\S]*?<\/a:p><a:p>[\s\S]*?<a:t>第二行<\/a:t>/);
  assert.match(slide, /<a:t>加粗<\/a:t>[\s\S]*?<\/a:p><a:p>[\s\S]*?<a:t>第三行<\/a:t>/);
  assert.deepEqual([...slide.matchAll(/<a:gridCol w="(\d+)"/g)].map(match => Math.round(Number(match[1]) / 9525)), [150, 250]);
  assert.match(slide, /gridSpan="2"/);
  for (const [paragraph] of slide.matchAll(/<a:p>[\s\S]*?<\/a:p>/g)) {
    assert.ok([...paragraph.matchAll(/<a:pPr\b/g)].length <= 1);
  }
  const ids = [...slide.matchAll(/<p:cNvPr id="(\d+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length);
});

test('professional HTML workflow renders and reuses native slides, regenerates one page, and delivers with zero image calls', { skip: !findChromeExecutable() }, async t => {
  const { root } = await fixtureTask();
  t.after(() => rm(join(root, '..'), { recursive: true, force: true }));
  const plan = await fixturePlan(3);
  plan.styles = (await loadBuiltInStyleCatalog()).styles;
  assert.equal(plan.styles[0]?.id, 'professional');
  assert.equal(plan.styles[0]?.name, '专业风格');
  assert.equal(plan.styles[0]?.engine, 'html');

  // 1. Planning -> plan-review
  let reply = await continueTask(root);
  assert.equal(reply.kind, 'work');
  const planResultPath = await taskPath(root, reply.work.resultPath);
  await writeFile(planResultPath, JSON.stringify({ workId: reply.work.id, contentRevision: (await readTask(root)).contentRevision, payload: plan }));
  reply = await continueTask(root, planResultPath);
  assert.equal(reply.kind, 'decision');
  assert.equal(reply.stage, 'plan-review');

  // 2. Select professional/3/mid with 0 paid image calls -> sample-generation
  reply = await decideTask(root, {
    decisionId: reply.id,
    action: 'select-style-and-generate-sample',
    styleId: 'professional',
    level: 3,
    paletteId: 'mid',
    callBudget: 0,
  });
  assert.equal(reply.kind, 'work');
  assert.equal(reply.work.kind, 'generate-batch');

  async function runHtmlBatch(batchReply: Extract<typeof reply, { kind: 'work' }>) {
    const state = await readTask(root);
    const job = await readBatchJob(root, state.activeJobId!);
    assert.equal(job.styleLock.recipe.engine, 'html');
    assert.equal(job.callBudget, 0);
    if (job.kind === 'deck') assert.equal(job.pages.filter(page => page.cached).length, 1);
    const pages = [];
    for (const page of job.pages) {
      if (page.cached) {
        pages.push({ slideId: page.slideId, status: 'cached' as const, artifact: page.cached, raw: null, provider: null, channel: null, referencesUsed: [] });
        continue;
      }
      const spec = plan.slides.find(s => s.slideId === page.slideId)!;
      if (job.kind === 'style-sample') {
        await assert.rejects(renderTaskHtmlPage(root, job.jobId, page.slideId, '<p>Invalid canvas</p>'));
        assert.equal((await readBatchCheckpoint(root, job.jobId)).inFlightSlideId, null);
      }
      const title = job.kind === 'page-regeneration' ? '更新后的战略页' : spec.title;
      const html = makeExecutiveHtmlSlide(title, spec.requiredText.join('；'));
      const rendered = await renderTaskHtmlPage(root, job.jobId, page.slideId, html);
      pages.push(rendered.page);
    }
    const cp = await readBatchCheckpoint(root, job.jobId);
    assert.equal(cp.requestCount, 0);
    const resPath = await taskPath(root, batchReply.work.resultPath);
    await writeFile(resPath, JSON.stringify({
      workId: batchReply.work.id,
      contentRevision: state.contentRevision,
      payload: { jobId: job.jobId, outcome: 'success', requestCount: 0, pages, routeSummary: ['html-pptx: native editable'] },
    }));
    return continueTask(root, resPath);
  }

  async function passQa(qaReply: Extract<typeof reply, { kind: 'work' }>) {
    assert.equal(qaReply.work.kind, 'review-images');
    const state = await readTask(root);
    const result = JSON.parse(await readFile(await taskPath(root, `generation/jobs/${state.activeJobId!}/result.json`), 'utf8'));
    const qaPayload = {
      pages: result.pages.map((p: any) => {
        const spec = plan.slides.find(s => s.slideId === p.slideId)!;
        return {
          slideId: p.slideId,
          sha256: p.artifact.sha256,
          requiredText: spec.requiredText.map(text => ({ text, present: true })),
          styleConsistent: true,
          hierarchyClear: true,
          forbiddenContentAbsent: true,
          notes: 'HTML 原生矢量渲染清晰，无溢出或畸变。',
        };
      }),
    };
    const qaResPath = await taskPath(root, qaReply.work.resultPath);
    await writeFile(qaResPath, JSON.stringify({ workId: qaReply.work.id, contentRevision: state.contentRevision, payload: qaPayload }));
    return continueTask(root, qaResPath);
  }

  // Sample batch -> sample QA -> sample-review
  reply = await runHtmlBatch(reply);
  assert.equal(reply.kind, 'work');
  reply = await passQa(reply);
  assert.equal(reply.kind, 'decision');
  assert.equal(reply.stage, 'sample-review');
  assert.equal((reply.details as any).executor, 'html-pptx');
  assert.equal((reply.details as any).callBudget, 0);

  // 3. Approve sample -> full deck batch -> deck QA -> deck-review
  reply = await decideTask(root, {
    decisionId: reply.id,
    action: 'approve-sample-and-generate-deck',
    callBudget: 0,
  });
  assert.equal(reply.kind, 'work');
  reply = await runHtmlBatch(reply);
  assert.equal(reply.kind, 'work');
  reply = await passQa(reply);
  assert.equal(reply.kind, 'decision');
  assert.equal(reply.stage, 'deck-review');

  // Verify complete deck is 100% native editable and passes verifyPptx
  const deckState = await readTask(root);
  const revision = await readTaskRevision(root, deckState.currentDeck!.revisionId);
  assert.equal(revision.editableSlideIds.length, 3);
  const deckAbsPath = await taskPath(root, deckState.currentDeck!.relativePath);
  const deckReport = await verifyPptx(deckAbsPath);
  assert.equal(deckReport.slideCount, 3);
  assert.deepEqual(deckReport.errors, []);

  // Regenerate a slide with a native chart, preserving the approved deck until adoption.
  const original = await readBoundedPptxArchiveFile(deckAbsPath);
  const before = revision.topology.entries;
  reply = await decideTask(root, {
    decisionId: reply.id, action: 'regenerate-page', pageNumber: 2,
    instruction: '更新战略页标题', callBudget: 0,
  });
  assert.equal(reply.kind, 'work');
  reply = await runHtmlBatch(reply);
  assert.equal(reply.kind, 'work');
  reply = await passQa(reply);
  assert.equal(reply.kind, 'decision');
  assert.equal(reply.stage, 'edit-review');
  assert.deepEqual((await readTask(root)).currentDeck, deckState.currentDeck);
  const session = reply.details as { candidatePath: string; presentedSha256: string };
  const candidate = await readBoundedPptxArchiveFile(await taskPath(root, session.candidatePath));
  for (const index of [0, 2]) {
    assert.equal(await candidate.file(before[index]!.slidePart)!.async('string'), await original.file(before[index]!.slidePart)!.async('string'));
  }
  const updated = await candidate.file(before[1]!.slidePart)!.async('string');
  assert.match(updated, /更新后的战略页/);
  assert.match(updated, /<c:chart\b/);
  reply = await decideTask(root, { decisionId: reply.id, action: 'confirm-agent-edit', confirmedSha256: session.presentedSha256 });
  assert.equal(reply.kind, 'decision');
  assert.equal(reply.stage, 'deck-review');

  // Confirm delivery.
  reply = await decideTask(root, { decisionId: reply.id, action: 'confirm-delivery' });
  assert.equal(reply.kind, 'done');
});
