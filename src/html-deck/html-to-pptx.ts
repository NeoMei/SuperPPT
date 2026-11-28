import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { resolvePresentationConstructor } from '../deck/presentation-service.js';
import { promoteExclusive } from '../project/exclusive.js';
import { extractSlideLayoutFromHtml } from './dom-extractor.js';
import { applyExecutiveOoxmlCraft, type ShapeCraftMetadata } from './ooxml-craft.js';
import { HtmlSlideLayoutSchema, type HtmlSlideLayout, type TextParagraph } from './schemas.js';
import { renderCircleIconPng, renderCoverBgPng } from './svg-assets.js';

const PptxGenJS: unknown = createRequire(import.meta.url)("pptxgenjs");

const cleanHex = (hex: string): string => (hex.startsWith('#') ? hex.slice(1) : hex).toUpperCase();
const dataUriPng = (buf: Buffer): string => `data:image/png;base64,${buf.toString('base64')}`;

type CellPadding = [number, number, number, number];

function tableMargin(paddingPt: CellPadding = [4, 8, 4, 8]): CellPadding {
  // PptxGenJS 4 selects the units for all four sides from the top margin.
  if (paddingPt[0] >= 1) return paddingPt;
  const [top, right, bottom, left] = paddingPt;
  return [top / 72, right / 72, bottom / 72, left / 72];
}

function buildTextProps(paragraphs: TextParagraph[], defaultFont: string) {
  const result: Array<{ text: string; options: Record<string, unknown> }> = [];
  for (const [paragraphIndex, paragraph] of paragraphs.entries()) {
    const lastParagraph = paragraphIndex === paragraphs.length - 1;
    for (const [runIndex, run] of paragraph.runs.entries()) {
      const lastRun = runIndex === paragraph.runs.length - 1;
      const lines = run.text.split(/\r?\n/);
      for (const [lineIndex, text] of lines.entries()) {
        const lastLine = lineIndex === lines.length - 1;
        result.push({
          text,
          options: {
            fontFace: run.fontName ?? defaultFont,
            fontSize: run.fontSizePt,
            bold: run.bold,
            italic: run.italic,
            color: cleanHex(run.color),
            align: paragraph.align,
            lineSpacingMultiple: paragraph.lineSpacing,
            paraSpaceAfter: paragraph.spaceAfterPt,
            breakLine: !lastLine || (lastRun && !lastParagraph),
            lang: 'zh-CN',
          },
        });
      }
    }
  }
  return result;
}

export async function buildPptxFromSlideLayouts(
  rawLayouts: HtmlSlideLayout[],
  outputPath: string,
  trustedRoot?: string,
): Promise<void> {
  if (!isAbsolute(outputPath) || !outputPath.endsWith('.pptx')) {
    throw new Error('PPTX output must be an absolute .pptx path');
  }
  if (!rawLayouts.length) throw new Error('PPTX requires at least one slide');
  const layouts = rawLayouts.map(item => HtmlSlideLayoutSchema.parse(item));
  const parent = dirname(outputPath);
  const canonicalParent = await realpath(parent);
  if (trustedRoot) {
    const canonicalRoot = await realpath(trustedRoot);
    const diff = relative(canonicalRoot, canonicalParent);
    if ((diff === '..' || diff.startsWith('..' + sep)) || isAbsolute(diff)) {
      throw new Error('PPTX output escaped the trusted root');
    }
  }
  const parentInfo = await lstat(parent);
  if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
    throw new Error('PPTX output parent must be a regular directory');
  }

  const temporary = await mkdtemp(join(canonicalParent, '.superppt-html-deck-'));
  const staged = join(temporary, 'deck.pptx');
  const target = join(canonicalParent, basename(outputPath));

  try {
    const Presentation = resolvePresentationConstructor(PptxGenJS);
    const prs = new Presentation();
    prs.layout = 'LAYOUT_WIDE';
    prs.author = 'SuperPPT Professional HTML Engine';
    prs.company = 'SuperPPT';
    prs.title = 'SuperPPT Editable Deck';
    const primaryFont = layouts[0]?.fontName ?? 'PingFang SC';
    prs.theme = { headFontFace: primaryFont, bodyFontFace: primaryFont };

    const perSlideMeta: ShapeCraftMetadata[] = [];

    for (let sIdx = 0; sIdx < layouts.length; sIdx += 1) {
      const layout = layouts[sIdx]!;
      const slide = prs.addSlide();
      slide.background = { color: cleanHex(layout.backgroundColor) };
      const meta: ShapeCraftMetadata = {
        fontName: layout.fontName,
        roundRects: [],
        shadowObjectNames: [],
        zeroMarginObjectNames: [],
      };
      let objCounter = 0;
      const nextName = (prefix: string) => `${prefix}-${sIdx + 1}-${++objCounter}`;

      for (const el of layout.elements) {
        if (el.kind === 'cover-bg') {
          const png = await renderCoverBgPng(el.paletteId);
          slide.addImage({
            data: dataUriPng(png),
            x: 0,
            y: 0,
            w: 13.333333,
            h: 7.5,
            objectName: nextName('cover-bg'),
            altText: 'Executive geometric cover background',
          });
        } else if (el.kind === 'rect') {
          const name = nextName('rect');
          const shapeType = el.rounded ? prs.ShapeType.roundRect : prs.ShapeType.rect;
          slide.addShape(shapeType, {
            x: el.xIn,
            y: el.yIn,
            w: el.wIn,
            h: el.hIn,
            fill: el.fillColor ? { color: cleanHex(el.fillColor) } : { type: 'none' },
            line: el.borderColor && el.borderPt > 0
              ? { color: cleanHex(el.borderColor), width: el.borderPt }
              : { type: 'none' },
            rectRadius: el.rounded ? Math.min(0.45, el.radiusIn / Math.max(Math.min(el.wIn, el.hIn), 0.1)) : undefined,
            objectName: name,
          });
          if (el.rounded) meta.roundRects.push({ objectName: name, wIn: el.wIn, hIn: el.hIn, radiusIn: el.radiusIn });
          if (el.shadow) meta.shadowObjectNames.push(name);
          meta.zeroMarginObjectNames.push(name);
        } else if (el.kind === 'text') {
          const name = nextName('text');
          const shapeType = el.rounded ? prs.ShapeType.roundRect : prs.ShapeType.rect;
          const hasBox = Boolean(el.fillColor || (el.borderColor && el.borderPt > 0) || el.shadow);
          // PptxGenJS 4 maps text-box inputs to left, right, bottom, top.
          const margin = [
            el.marginLIn * 72,
            el.marginRIn * 72,
            el.marginBIn * 72,
            el.marginTIn * 72,
          ] as [number, number, number, number];
          slide.addText(buildTextProps(el.paragraphs, layout.fontName) as Parameters<typeof slide.addText>[0], {
            x: el.xIn,
            y: el.yIn,
            w: el.wIn,
            h: el.hIn,
            valign: el.valign,
            margin,
            wrap: el.wordWrap,
            shape: hasBox ? shapeType : undefined,
            fill: el.fillColor ? { color: cleanHex(el.fillColor) } : undefined,
            line: el.borderColor && el.borderPt > 0
              ? { color: cleanHex(el.borderColor), width: el.borderPt }
              : undefined,
            rectRadius: hasBox && el.rounded
              ? Math.min(0.45, el.radiusIn / Math.max(Math.min(el.wIn, el.hIn), 0.1))
              : undefined,
            objectName: name,
          });
          if (hasBox && el.rounded) meta.roundRects.push({ objectName: name, wIn: el.wIn, hIn: el.hIn, radiusIn: el.radiusIn });
          if (hasBox && el.shadow) meta.shadowObjectNames.push(name);
        } else if (el.kind === 'table') {
          const tableRows = el.rows.map(row => row.map(cell => ({
            text: buildTextProps(cell.paragraphs, layout.fontName),
            options: {
              fill: cell.fillColor ? { color: cleanHex(cell.fillColor) } : undefined,
              border: cell.borders
                ? cell.borders.map(border => border
                  ? { type: 'solid', pt: border.widthPt, color: cleanHex(border.color) }
                  : { type: 'none' })
                : { type: 'solid', pt: 0.75, color: cleanHex(cell.borderColor) },
              valign: cell.valign,
              margin: tableMargin(cell.paddingPt),
              ...(cell.colSpan ? { colspan: cell.colSpan } : {}),
              ...(cell.rowSpan ? { rowspan: cell.rowSpan } : {}),
            },
          })));
          slide.addTable(tableRows as Parameters<typeof slide.addTable>[0], {
            x: el.xIn,
            y: el.yIn,
            w: el.wIn,
            h: el.hIn,
            colW: el.colWidthsIn,
            rowH: el.rowHeightsIn,
            autoPage: false,
          });
        } else if (el.kind === 'doughnut') {
          const size = Math.min(el.wIn, el.hIn);
          slide.addChart(prs.ChartType.doughnut, [{
            name: 'Series',
            labels: el.categories,
            values: el.values,
          }], {
            x: el.xIn,
            y: el.yIn,
            w: size,
            h: size,
            showLegend: false,
            showTitle: false,
            showPercent: false,
            showValue: false,
            chartColors: el.colors.map(cleanHex),
            dataBorder: { pt: 2, color: 'FFFFFF' },
            holeSize: el.holeSizePct,
          });

          if (el.centerBig || el.centerSub) {
            const boxS = size * 0.54;
            const centerParas: TextParagraph[] = [];
            if (el.centerBig) {
              centerParas.push({
                runs: [{ text: el.centerBig, fontSizePt: 26, bold: true, italic: false, color: el.centerBigColor, fontName: layout.fontName }],
                align: 'center',
                lineSpacing: 1.05,
                spaceAfterPt: 0,
              });
            }
            if (el.centerSub) {
              centerParas.push({
                runs: [{ text: el.centerSub, fontSizePt: 8.5, bold: false, italic: false, color: el.centerSubColor, fontName: layout.fontName }],
                align: 'center',
                lineSpacing: 1.15,
                spaceAfterPt: 0,
              });
            }
            slide.addText(buildTextProps(centerParas, layout.fontName) as Parameters<typeof slide.addText>[0], {
              x: el.xIn + (size - boxS) / 2,
              y: el.yIn + (size - boxS * 0.65) / 2,
              w: boxS,
              h: boxS * 0.65,
              valign: 'middle',
              margin: 0,
              objectName: nextName('doughnut-center'),
            });
          }
        } else if (el.kind === 'stacked-bar') {
          const totalRatio = el.segments.reduce((sum, seg) => sum + seg.ratio, 0) || 1;
          const totalGap = el.gapIn * Math.max(0, el.segments.length - 1);
          const usableW = el.wIn - totalGap;
          let cursorX = el.xIn;
          for (const seg of el.segments) {
            const segW = usableW * (seg.ratio / totalRatio);
            const name = nextName('stacked-seg');
            slide.addText(seg.label, {
              x: cursorX,
              y: el.yIn,
              w: segW,
              h: el.hIn,
              shape: prs.ShapeType.roundRect,
              fill: { color: cleanHex(seg.color) },
              line: { type: 'none' },
              fontFace: layout.fontName,
              fontSize: el.fontSizePt,
              bold: true,
              color: cleanHex(seg.textColor),
              align: 'center',
              valign: 'middle',
              margin: 0,
              lang: 'zh-CN',
              objectName: name,
            });
            meta.roundRects.push({ objectName: name, wIn: segW, hIn: el.hIn, radiusIn: el.radiusIn });
            cursorX += segW + el.gapIn;
          }
        } else if (el.kind === 'bar-chart') {
          const maxVal = el.maxValue ?? Math.max(...el.items.map(i => i.value), 1);
          const count = el.items.length;
          if (el.orientation === 'horizontal') {
            const rowH = el.hIn / count;
            const barH = Math.min(0.32, rowH * 0.56);
            const labelW = Math.min(2.2, el.wIn * 0.30);
            const valW = Math.min(1.0, el.wIn * 0.16);
            const gap = Math.min(0.08, el.wIn * 0.04);
            const trackW = el.wIn - labelW - valW - 2 * gap;
            for (let i = 0; i < count; i += 1) {
              const item = el.items[i]!;
              const rowY = el.yIn + i * rowH + (rowH - barH) / 2;
              slide.addText(item.label, {
                x: el.xIn,
                y: rowY,
                w: labelW,
                h: barH,
                fontFace: layout.fontName,
                fontSize: 10.5,
                bold: true,
                color: cleanHex(el.labelColor),
                align: 'right',
                valign: 'middle',
                margin: [0, 6, 0, 0],
                lang: 'zh-CN',
                objectName: nextName('bar-label'),
              });
              const fillW = trackW * (item.value / maxVal);
              if (fillW > 0) {
                const barName = nextName('bar-fill');
                slide.addShape(prs.ShapeType.roundRect, {
                  x: el.xIn + labelW + gap,
                  y: rowY,
                  w: fillW,
                  h: barH,
                  fill: { color: cleanHex(item.color) },
                  line: { type: 'none' },
                  objectName: barName,
                });
                meta.roundRects.push({ objectName: barName, wIn: fillW, hIn: barH, radiusIn: 0.05 });
                meta.zeroMarginObjectNames.push(barName);
              }
              slide.addText(item.displayValue ?? String(item.value), {
                x: el.xIn + labelW + 2 * gap + fillW,
                y: rowY,
                w: valW,
                h: barH,
                fontFace: layout.fontName,
                fontSize: 10.5,
                bold: true,
                color: cleanHex(el.valueColor),
                align: 'left',
                valign: 'middle',
                margin: 0,
                lang: 'zh-CN',
                objectName: nextName('bar-val'),
              });
            }
          } else {
            const colW = el.wIn / count;
            const barW = Math.min(0.65, colW * 0.56);
            const labelH = Math.min(0.30, el.hIn * 0.24);
            const valH = Math.min(0.24, el.hIn * 0.20);
            const gap = Math.min(0.04, el.hIn * 0.05);
            const trackH = el.hIn - labelH - valH - gap;
            for (let i = 0; i < count; i += 1) {
              const item = el.items[i]!;
              const colX = el.xIn + i * colW + (colW - barW) / 2;
              const barH = trackH * (item.value / maxVal);
              const barY = el.yIn + valH + (trackH - barH);
              if (barH > 0) {
                const barName = nextName('vbar-fill');
                slide.addShape(prs.ShapeType.roundRect, {
                  x: colX,
                  y: barY,
                  w: barW,
                  h: barH,
                  fill: { color: cleanHex(item.color) },
                  line: { type: 'none' },
                  objectName: barName,
                });
                meta.roundRects.push({ objectName: barName, wIn: barW, hIn: barH, radiusIn: 0.05 });
                meta.zeroMarginObjectNames.push(barName);
              }
              slide.addText(item.displayValue ?? String(item.value), {
                x: el.xIn + i * colW,
                y: barY - valH,
                w: colW,
                h: valH,
                fontFace: layout.fontName,
                fontSize: 10,
                bold: true,
                color: cleanHex(el.valueColor),
                align: 'center',
                valign: 'bottom',
                margin: 0,
                lang: 'zh-CN',
                objectName: nextName('vbar-val'),
              });
              slide.addText(item.label, {
                x: el.xIn + i * colW,
                y: el.yIn + valH + trackH + gap,
                w: colW,
                h: labelH,
                fontFace: layout.fontName,
                fontSize: 9.5,
                color: cleanHex(el.labelColor),
                align: 'center',
                valign: 'top',
                margin: 0,
                lang: 'zh-CN',
                objectName: nextName('vbar-label'),
              });
            }
          }
        } else if (el.kind === 'arrow') {
          const arrowMap = {
            right: prs.ShapeType.rightArrow,
            up: prs.ShapeType.upArrow,
            down: prs.ShapeType.downArrow,
            left: prs.ShapeType.leftArrow,
          };
          const name = nextName('arrow');
          slide.addShape(arrowMap[el.direction], {
            x: el.xIn,
            y: el.yIn,
            w: el.wIn,
            h: el.hIn,
            fill: { color: cleanHex(el.fillColor) },
            line: { type: 'none' },
            objectName: name,
          });
          meta.zeroMarginObjectNames.push(name);
        } else if (el.kind === 'icon') {
          const png = await renderCircleIconPng({
            iconName: el.iconName,
            bgColor: el.bgColor,
            strokeColor: el.strokeColor,
          });
          slide.addImage({
            data: dataUriPng(png),
            x: el.xIn,
            y: el.yIn,
            w: el.sizeIn,
            h: el.sizeIn,
            objectName: nextName('icon'),
            altText: el.iconName ?? 'vector icon',
          });
        }
      }

      perSlideMeta.push(meta);
    }

    await prs.writeFile({ fileName: staged, compression: true });
    await applyExecutiveOoxmlCraft(staged, perSlideMeta);
    await promoteExclusive(staged, target);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function buildPptxFromHtmlSlides(
  slides: Array<{ id: string; html: string }>,
  outputPath: string,
  options: { trustedRoot?: string; chromePath?: string } = {},
): Promise<HtmlSlideLayout[]> {
  const layouts: HtmlSlideLayout[] = [];
  for (const slide of slides) {
    layouts.push(await extractSlideLayoutFromHtml(slide.html, { slideId: slide.id, chromePath: options.chromePath }));
  }
  await buildPptxFromSlideLayouts(layouts, outputPath, options.trustedRoot);
  return layouts;
}
