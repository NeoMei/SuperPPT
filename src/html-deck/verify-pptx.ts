import { posix } from 'node:path';
import { SaxesParser } from 'saxes';
import sharp, { type Metadata } from 'sharp';
import { readBoundedPptxArchiveFile } from '../deck-revisions/archive.js';
import { EXACT_SLIDE_HEIGHT_EMU, EXACT_SLIDE_WIDTH_EMU } from './ooxml-craft.js';
import { PptxVerificationReportSchema, type PptxVerificationReport } from './schemas.js';

const drawing = 'http://schemas.openxmlformats.org/drawingml/2006';
const officeRels = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const prefixes = new Map([
  ['http://schemas.openxmlformats.org/presentationml/2006/main', 'p'],
  [`${drawing}/main`, 'a'],
  [`${drawing}/chart`, 'c'],
  [officeRels, 'r'],
  ['http://schemas.openxmlformats.org/package/2006/relationships', 'rel'],
]);
const EMU_PER_IN = 914400;
const PX_PER_IN = 96;
const SLIDE_W_IN = EXACT_SLIDE_WIDTH_EMU / EMU_PER_IN;
const SLIDE_H_IN = EXACT_SLIDE_HEIGHT_EMU / EMU_PER_IN;
const BOUNDS_TOLERANCE_IN = 0.02;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const jpegSignature = Buffer.from([255, 216, 255]);

type XmlNode = { name: string; attrs: Map<string, string>; children: XmlNode[]; text: string };
type Box = { x: number; y: number; w: number; h: number };
type Insets = { left: number; right: number; top: number; bottom: number };
type TextEstimate = { text: string; fontPt: number; lineSpacing: number };
type RelationshipKind = 'slide' | 'image' | 'chart';
type Archive = Awaited<ReturnType<typeof readBoundedPptxArchiveFile>>;

function qualifiedName(uri: string, local: string): string {
  if (!uri) return local;
  const prefix = prefixes.get(uri);
  return prefix ? `${prefix}:${local}` : `{${uri}}${local}`;
}

function parseXml(xml: string): XmlNode {
  const parser = new SaxesParser({ xmlns: true });
  const stack: XmlNode[] = [];
  let root: XmlNode | undefined;
  parser.on('doctype', () => { throw new Error('PPTX XML must not contain a DTD'); });
  parser.on('opentag', tag => {
    const node: XmlNode = {
      name: qualifiedName(tag.uri, tag.local),
      attrs: new Map(Object.values(tag.attributes).map(attr => [qualifiedName(attr.uri, attr.local), attr.value])),
      children: [],
      text: '',
    };
    const parent = stack.at(-1);
    if (parent) parent.children.push(node);
    else root = node;
    stack.push(node);
  });
  parser.on('closetag', () => { stack.pop(); });
  const appendText = (text: string) => {
    const node = stack.at(-1);
    if (node && (node.name === 'a:t' || node.name === 'c:v')) node.text += text;
  };
  parser.on('text', appendText);
  parser.on('cdata', appendText);
  parser.write(xml).close();
  if (!root) throw new Error('Missing PPTX XML root');
  return root;
}

function child(node: XmlNode | undefined, ...path: string[]): XmlNode | undefined {
  return path.reduce<XmlNode | undefined>((current, name) => current?.children.find(item => item.name === name), node);
}

function children(node: XmlNode | undefined, name: string): XmlNode[] {
  return node?.children.filter(item => item.name === name) ?? [];
}

const attr = (node: XmlNode | undefined, name: string): string | undefined => node?.attrs.get(name);
const flag = (value: string | undefined): boolean => value === '1' || value === 'true';
const escapeHtml = (value: string): string =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

function integer(value: string | undefined): number | undefined {
  if (value === undefined || !/^-?\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

const inches = (value: string | undefined, fallback = 0): number => (integer(value) ?? fallback * EMU_PER_IN) / EMU_PER_IN;
const px = (valueIn: number): string => `${(valueIn * PX_PER_IN).toFixed(2)}px`;
const points = (value: string | undefined, fallback = 0): number => (integer(value) ?? fallback * 100) / 100;
const charWidthEm = (ch: string): number => ch.charCodeAt(0) <= 0x7f ? 0.54 : 1.02;

export function estimateCjkTextHeightPt(
  paragraphs: TextEstimate[],
  boxWIn: number,
  mlIn: number,
  mrIn: number,
): number {
  const availablePt = Math.max((boxWIn - mlIn - mrIn) * 72, 1);
  let totalPt = 0;
  for (const { text, fontPt, lineSpacing } of paragraphs) {
    for (const subline of text.split('\n')) {
      let currentWidth = 0;
      let lines = 1;
      for (const ch of subline) {
        const width = charWidthEm(ch) * fontPt;
        if (currentWidth + width > availablePt && currentWidth > 0) {
          lines += 1;
          currentWidth = 0;
        }
        currentWidth += width;
      }
      totalPt += lines * fontPt * lineSpacing;
    }
  }
  return totalPt;
}

function solidColor(node: XmlNode | undefined): string | undefined {
  const value = attr(child(node, 'a:solidFill', 'a:srgbClr'), 'val');
  return value && /^[0-9a-f]{6}$/i.test(value) ? `#${value.toUpperCase()}` : undefined;
}

function border(line: XmlNode | undefined) {
  const color = solidColor(line);
  return color ? { color, width: Math.max(0, inches(attr(line, 'w'), 1 / 72)) } : undefined;
}

function borderCss(line: XmlNode | undefined): string {
  const stroke = border(line);
  return stroke ? `${px(stroke.width)} solid ${stroke.color}` : 'none';
}

function readBox(transform: XmlNode | undefined): Box | undefined {
  const offset = child(transform, 'a:off');
  const extent = child(transform, 'a:ext');
  const x = integer(attr(offset, 'x'));
  const y = integer(attr(offset, 'y'));
  const w = integer(attr(extent, 'cx'));
  const h = integer(attr(extent, 'cy'));
  if (x === undefined || y === undefined || w === undefined || h === undefined || w <= 0 || h <= 0) return undefined;
  return { x: x / EMU_PER_IN, y: y / EMU_PER_IN, w: w / EMU_PER_IN, h: h / EMU_PER_IN };
}

function position({ x, y, w, h }: Box): string {
  return `position:absolute;left:${px(x)};top:${px(y)};width:${px(w)};height:${px(h)};`;
}

function coordinates({ x, y, w, h }: Box): string {
  return `(${x.toFixed(2)},${y.toFixed(2)},${w.toFixed(2)}x${h.toFixed(2)} in)`;
}

function auditBounds(box: Box, label: string, errors: string[]) {
  const { x, y, w, h } = box;
  if (x < -BOUNDS_TOLERANCE_IN || y < -BOUNDS_TOLERANCE_IN ||
      x + w > SLIDE_W_IN + BOUNDS_TOLERANCE_IN || y + h > SLIDE_H_IN + BOUNDS_TOLERANCE_IN) {
    errors.push(`${label} out of bounds at ${coordinates(box)}`);
  }
}

async function readXml(archive: Archive, part: string): Promise<XmlNode | undefined> {
  const xml = await archive.file(part)?.async('string');
  return xml === undefined ? undefined : parseXml(xml);
}

async function readRelationships(archive: Archive, part: string): Promise<Map<string, XmlNode>> {
  const root = await readXml(archive, posix.join(posix.dirname(part), '_rels', `${posix.basename(part)}.rels`));
  const relationships = new Map<string, XmlNode>();
  for (const relation of children(root, 'rel:Relationship')) {
    const id = attr(relation, 'Id');
    if (!id) continue;
    if (relationships.has(id)) throw new Error(`Duplicate PPTX relationship ${id} in ${part}`);
    relationships.set(id, relation);
  }
  return relationships;
}

const partPaths: Record<RelationshipKind, RegExp> = {
  slide: /^ppt\/slides\/[^/]+\.xml$/,
  image: /^ppt\/media\/[^/]+$/,
  chart: /^ppt\/charts\/[^/]+\.xml$/,
};

function resolvePart(
  relationships: Map<string, XmlNode>, from: string, id: string | undefined,
  kind: RelationshipKind, label: string, diagnostics: string[],
): string | undefined {
  const relation = id ? relationships.get(id) : undefined;
  const reason = attr(relation, 'TargetMode') === 'External' ? 'external'
    : attr(relation, 'Type') !== `${officeRels}/${kind}` ? 'missing or invalid'
    : undefined;
  if (reason) {
    diagnostics.push(`${label} has ${reason} ${kind} relationship ${JSON.stringify(id ?? '(no ID)')}`);
    return undefined;
  }
  const target = attr(relation, 'Target');
  if (target && /^[a-z0-9_./-]+$/i.test(target)) {
    const path = target.startsWith('/') ? posix.normalize(target).slice(1) : posix.join(posix.dirname(from), target);
    if (partPaths[kind].test(path)) return path;
  }
  diagnostics.push(`${label} has invalid ${kind} target for relationship ${JSON.stringify(id)}`);
  return undefined;
}

const textAlignment = new Map([['ctr', 'center'], ['r', 'right'], ['just', 'justify']]);

function renderParagraph(paragraph: XmlNode) {
  const properties = child(paragraph, 'a:pPr');
  const defaultRun = child(properties, 'a:defRPr');
  const align = textAlignment.get(attr(properties, 'algn') ?? '') ?? 'left';
  const lineSpace = child(properties, 'a:lnSpc');
  const absoluteLinePt = points(attr(child(lineSpace, 'a:spcPts'), 'val'));
  const relativeLine = (integer(attr(child(lineSpace, 'a:spcPct'), 'val')) ?? 125000) / 100000;
  const afterPt = points(attr(child(properties, 'a:spcAft', 'a:spcPts'), 'val'));
  const beforePt = points(attr(child(properties, 'a:spcBef', 'a:spcPts'), 'val'));
  const runs: string[] = [];
  let text = '';
  let fontPt = 0;
  for (const run of paragraph.children) {
    if (run.name === 'a:br') {
      text += '\n';
      runs.push('<br>');
      continue;
    }
    if (run.name !== 'a:r' && run.name !== 'a:fld') continue;
    const style = child(run, 'a:rPr');
    const size = Math.max(1, points(attr(style, 'sz') ?? attr(defaultRun, 'sz'), 11.5));
    const color = solidColor(style) ?? solidColor(defaultRun) ?? '#1E293B';
    const weight = flag(attr(style, 'b') ?? attr(defaultRun, 'b')) ? '700' : '400';
    const italic = flag(attr(style, 'i') ?? attr(defaultRun, 'i')) ? 'italic' : 'normal';
    const face = attr(child(style, 'a:latin'), 'typeface') ?? attr(child(defaultRun, 'a:latin'), 'typeface');
    // Only font family names with inert characters enter CSS.
    const font = face && /^[\p{L}\p{M}\p{N} ._-]{1,100}$/u.test(face) ? `font-family:'${face}','PingFang SC',sans-serif;` : '';
    const value = child(run, 'a:t')?.text ?? '';
    text += value;
    fontPt = Math.max(fontPt, size);
    runs.push(`<span style="font-size:${size}pt;font-weight:${weight};font-style:${italic};color:${color};${font}">${escapeHtml(value).replaceAll('\n', '<br>')}</span>`);
  }
  fontPt ||= Math.max(1, points(attr(child(paragraph, 'a:endParaRPr'), 'sz'), 11.5));
  const linePt = absoluteLinePt || relativeLine * fontPt;
  return {
    html: `<div style="text-align:${align};font-size:${fontPt}pt;line-height:${linePt.toFixed(2)}pt;margin:${beforePt}pt 0 ${afterPt}pt;">${runs.join('') || '&nbsp;'}</div>`,
    estimate: { text, fontPt, lineSpacing: linePt / fontPt },
    spacingPt: beforePt + afterPt,
  };
}

function renderText(
  body: XmlNode | undefined, box: Box, insets: Insets, anchor: string | undefined,
  wrap: boolean, label: string, warnings: string[],
): string {
  const paragraphs = children(body, 'a:p').map(renderParagraph);
  const text = paragraphs.map(p => p.estimate.text).join(' ').trim();
  if (!text) return '';
  const { left, right, top, bottom } = insets;
  const estimates = paragraphs.map(p => p.estimate);
  const heightPt = estimateCjkTextHeightPt(estimates, wrap ? box.w : Infinity, left, right)
    + paragraphs.reduce((sum, p) => sum + p.spacingPt, 0);
  function warn(axis: 'vertically' | 'horizontally', estimated: number, available: number) {
    if (estimated > available * 1.12) {
      const excerpt = Array.from(text.replace(/\s+/g, ' '));
      const sample = excerpt.slice(0, 40).join('') + (excerpt.length > 40 ? '…' : '');
      warnings.push(`${label} potential overflow ${axis} (estimated ${estimated.toFixed(1)}pt > available ${available.toFixed(1)}pt) at ${coordinates(box)}: ${JSON.stringify(sample)}`);
    }
  }
  warn('vertically', heightPt, Math.max(0, (box.h - top - bottom) * 72));
  if (!wrap) {
    let longestPt = 0;
    for (const { fontPt, text } of estimates) {
      for (const line of text.split('\n')) {
        let width = 0;
        for (const ch of line) width += charWidthEm(ch) * fontPt;
        longestPt = Math.max(width, longestPt);
      }
    }
    warn('horizontally', longestPt, Math.max(0, (box.w - left - right) * 72));
  }
  const justify = anchor === 'ctr' ? 'center' : anchor === 'b' ? 'flex-end' : 'flex-start';
  const padding = `${px(top)} ${px(right)} ${px(bottom)} ${px(left)}`;
  const whiteSpace = wrap ? 'white-space:pre-wrap;overflow-wrap:anywhere;' : 'white-space:pre;';
  return `<div style="box-sizing:border-box;height:100%;display:flex;flex-direction:column;justify-content:${justify};padding:${padding};overflow:hidden;${whiteSpace}">${paragraphs.map(p => p.html).join('')}</div>`;
}

function arrowPoints(preset: string, { w, h }: Box): string | undefined {
  const short = Math.min(w, h) / 2;
  const right = (100 - short / w * 100).toFixed(2);
  const left = (short / w * 100).toFixed(2);
  const up = (short / h * 100).toFixed(2);
  const down = (100 - short / h * 100).toFixed(2);
  switch (preset) {
    case 'rightArrow': return `0,25 ${right},25 ${right},0 100,50 ${right},100 ${right},75 0,75`;
    case 'leftArrow': return `100,25 ${left},25 ${left},0 0,50 ${left},100 ${left},75 100,75`;
    case 'upArrow': return `25,100 25,${up} 0,${up} 50,0 100,${up} 75,${up} 75,100`;
    case 'downArrow': return `25,0 25,${down} 0,${down} 50,100 100,${down} 75,${down} 75,0`;
    default: return undefined;
  }
}

function renderShape(shape: XmlNode, box: Box, label: string, errors: string[], warnings: string[]): string {
  const props = child(shape, 'p:spPr');
  const geometry = child(props, 'a:prstGeom');
  const preset = attr(geometry, 'prst') ?? 'rect';
  const fill = solidColor(props) ?? 'transparent';
  const line = child(props, 'a:ln');
  const arrow = arrowPoints(preset, box);
  if (arrow) {
    const stroke = border(line);
    const outline = stroke ? ` stroke="${stroke.color}" stroke-width="${px(stroke.width)}" vector-effect="non-scaling-stroke"` : '';
    return `<svg viewBox="0 0 100 100" preserveAspectRatio="none" style="${position(box)}"><polygon points="${arrow}" fill="${fill}"${outline}/></svg>`;
  }
  if (!['rect', 'roundRect', 'ellipse'].includes(preset) || child(props, 'a:custGeom')) {
    errors.push(`${label} uses unsupported shape geometry ${JSON.stringify(child(props, 'a:custGeom') ? 'custom' : preset)}`);
    return '';
  }
  const adjustment = attr(child(geometry, 'a:avLst', 'a:gd'), 'fmla')?.match(/^val (\d+)$/)?.[1];
  const radius = preset === 'roundRect' ? px(Math.min(box.w, box.h) * Math.min(0.5, (integer(adjustment) ?? 16667) / 100000))
    : preset === 'ellipse' ? '50%' : '0';
  const shadow = child(props, 'a:effectLst', 'a:outerShdw') ? 'box-shadow:0 3px 10px rgba(15,23,42,0.08);' : '';
  const body = child(shape, 'p:txBody');
  const bodyProps = child(body, 'a:bodyPr');
  const insets = {
    left: inches(attr(bodyProps, 'lIns'), 0.1),
    right: inches(attr(bodyProps, 'rIns'), 0.1),
    top: inches(attr(bodyProps, 'tIns'), 0.05),
    bottom: inches(attr(bodyProps, 'bIns'), 0.05),
  };
  const content = renderText(body, box, insets, attr(bodyProps, 'anchor'), attr(bodyProps, 'wrap') !== 'none', label, warnings);
  return `<div style="${position(box)}box-sizing:border-box;background:${fill};border:${borderCss(line)};border-radius:${radius};${shadow}overflow:hidden;">${content}</div>`;
}

const tableBorders = [['left', 'lnL'], ['right', 'lnR'], ['top', 'lnT'], ['bottom', 'lnB']];

function gridOffsets(lengths: number[]): number[] {
  const offsets = [0];
  for (const length of lengths) offsets.push(offsets.at(-1)! + length);
  return offsets;
}

function renderTable(table: XmlNode, frame: Box, label: string, errors: string[], warnings: string[]): string {
  const widths = children(child(table, 'a:tblGrid'), 'a:gridCol').map(col => inches(attr(col, 'w')));
  const rows = children(table, 'a:tr');
  const heights = rows.map(row => inches(attr(row, 'h')));
  if (!widths.length || !heights.length || widths.some(w => w <= 0) || heights.some(h => h <= 0)) {
    errors.push(`${label} has missing or invalid table grid dimensions`);
    return '';
  }
  const xs = gridOffsets(widths);
  const ys = gridOffsets(heights);
  const box = { ...frame, w: xs.at(-1)!, h: ys.at(-1)! };
  if (Math.abs(box.w - frame.w) > 0.00001 || Math.abs(box.h - frame.h) > 0.00001) {
    auditBounds(box, `${label} grid`, errors);
  }
  const columns = widths.map(w => `<col style="width:${px(w)}">`).join('');
  const rowHtml = rows.map((row, r) => {
    const cells = children(row, 'a:tc').map((cell, c) => {
      if (flag(attr(cell, 'hMerge')) || flag(attr(cell, 'vMerge'))) return '';
      if (c >= widths.length) {
        errors.push(`${label} row ${r + 1} has a cell without a grid column`);
        return '';
      }
      const cols = Math.min(widths.length - c, Math.max(1, integer(attr(cell, 'gridSpan')) ?? 1));
      const rowSpan = Math.min(rows.length - r, Math.max(1, integer(attr(cell, 'rowSpan')) ?? 1));
      const cellBox = {
        x: box.x + xs[c]!, y: box.y + ys[r]!,
        w: xs[c + cols]! - xs[c]!, h: ys[r + rowSpan]! - ys[r]!,
      };
      const props = child(cell, 'a:tcPr');
      const fill = solidColor(props) ?? 'transparent';
      const borders = tableBorders.map(([side, element]) => `border-${side}:${borderCss(child(props, `a:${element}`))};`).join('');
      const insets = {
        left: inches(attr(props, 'marL'), 0.1),
        right: inches(attr(props, 'marR'), 0.1),
        top: inches(attr(props, 'marT'), 0.05),
        bottom: inches(attr(props, 'marB'), 0.05),
      };
      const content = renderText(child(cell, 'a:txBody'), cellBox, insets, attr(props, 'anchor'), true,
        `${label} row ${r + 1}, column ${c + 1}`, warnings);
      return `<td colspan="${cols}" rowspan="${rowSpan}" style="padding:0;background:${fill};${borders}"><div style="height:${px(cellBox.h)};overflow:hidden;">${content}</div></td>`;
    }).join('');
    return `<tr style="height:${px(heights[r]!)}">${cells}</tr>`;
  }).join('');
  return `<table style="${position(box)}border-collapse:collapse;table-layout:fixed;"><colgroup>${columns}</colgroup><tbody>${rowHtml}</tbody></table>`;
}

async function renderPicture(
  archive: Archive, path: string, box: Box, label: string, errors: string[],
): Promise<string> {
  const bytes = await archive.file(path)?.async('nodebuffer');
  if (!bytes) {
    errors.push(`${label} refers to missing image part ${path}`);
    return '';
  }
  const mime = bytes.subarray(0, pngSignature.length).equals(pngSignature) ? 'image/png'
    : bytes.subarray(0, jpegSignature.length).equals(jpegSignature) ? 'image/jpeg'
    : undefined;
  if (!mime) {
    errors.push(`${label} uses unsupported image data in ${path}`);
    return '';
  }
  let metadata: Metadata;
  try {
    metadata = await sharp(bytes).metadata();
  } catch {
    errors.push(`${label} cannot read image dimensions in ${path}`);
    return '';
  }
  const { width, height } = metadata;
  const nativeRatio = width / height;
  const boxRatio = box.w / box.h;
  if (Math.abs(nativeRatio - boxRatio) / nativeRatio > 0.02) {
    errors.push(`${label} image distortion (${path}): native ${width}x${height} (ratio ${nativeRatio.toFixed(3)}) vs box ${coordinates(box)} (ratio ${boxRatio.toFixed(3)})`);
  }
  return `<img alt="" src="data:${mime};base64,${bytes.toString('base64')}" style="${position(box)}object-fit:fill;">`;
}

function chartPoints(series: XmlNode, tag: 'cat' | 'val'): Map<number, string> {
  const data = child(series, `c:${tag}`);
  const type = tag === 'cat' ? 'str' : 'num';
  const cache = child(data, `c:${type}Ref`, `c:${type}Cache`) ?? child(data, `c:${type}Lit`);
  const result = new Map<number, string>();
  for (const point of children(cache, 'c:pt')) {
    const index = integer(attr(point, 'idx'));
    if (index !== undefined && index >= 0) result.set(index, child(point, 'c:v')?.text ?? '');
  }
  return result;
}

function renderDoughnut(chartSpace: XmlNode, box: Box, label: string, errors: string[]): string {
  const doughnut = child(chartSpace, 'c:chart', 'c:plotArea', 'c:doughnutChart');
  const [series, ...otherSeries] = children(doughnut, 'c:ser');
  if (!series || otherSeries.length > 0) {
    errors.push(`${label} must contain a single supported doughnut series`);
    return '';
  }
  const values = [...chartPoints(series, 'val')].sort(([a], [b]) => a - b)
    .map(([index, value]) => ({ index, value: Number(value) }));
  const total = values.reduce((sum, point) => sum + point.value, 0);
  if (!Number.isFinite(total) || total <= 0 || values.some(point => point.value < 0)) {
    errors.push(`${label} has no usable positive doughnut values in its chart cache`);
    return '';
  }
  const categories = chartPoints(series, 'cat');
  const styles = new Map(children(series, 'c:dPt').map(point =>
    [integer(attr(child(point, 'c:idx'), 'val')), child(point, 'c:spPr')]));
  const palette = ['#0F294A', '#0D9488', '#C88A2E'];
  const hole = Math.min(90, Math.max(10, integer(attr(child(doughnut, 'c:holeSize'), 'val')) ?? 50));
  const firstAngle = (integer(attr(child(doughnut, 'c:firstSliceAng'), 'val')) ?? 0) % 360;
  const outer = 44;
  const inner = outer * hole / 100;
  const radius = (outer + inner) / 2;
  const ringWidth = outer - inner;
  let offset = 0;
  const segments: string[] = [];
  const separators: string[] = [];
  for (const { index, value } of values) {
    if (value === 0) continue;
    const style = styles.get(index);
    const color = solidColor(style) ?? palette[index % palette.length]!;
    const size = value / total * 100;
    const dash = size < 100 ? ` stroke-dasharray="${size} 100" stroke-dashoffset="${-offset}"` : '';
    const rotation = `rotate(${firstAngle - 90} 50 50)`;
    const category = categories.get(index);
    const title = category ? `<title>${escapeHtml(category)}: ${value}</title>` : '';
    segments.push(`<circle cx="50" cy="50" r="${radius}" fill="none" stroke="${color}" stroke-width="${ringWidth}" pathLength="100"${dash} transform="${rotation}">${title}</circle>`);
    const stroke = border(child(style, 'a:ln'));
    if (stroke?.width && size < 100) {
      const angle = (firstAngle - 90 + offset * 3.6) * Math.PI / 180;
      const x1 = (50 + inner * Math.cos(angle)).toFixed(3);
      const y1 = (50 + inner * Math.sin(angle)).toFixed(3);
      const x2 = (50 + outer * Math.cos(angle)).toFixed(3);
      const y2 = (50 + outer * Math.sin(angle)).toFixed(3);
      separators.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke.color}" stroke-width="${px(stroke.width)}" vector-effect="non-scaling-stroke"/>`);
    }
    offset += size;
  }
  return `<svg aria-label="Doughnut chart" viewBox="0 0 100 100" style="${position(box)}">${segments.join('')}${separators.join('')}</svg>`;
}

async function renderSlide(
  archive: Archive, part: string | undefined, slideNumber: number, errors: string[], warnings: string[],
): Promise<string> {
  const slideLabel = `P${slideNumber}`;
  const slide = part ? await readXml(archive, part) : undefined;
  const relationships = part ? await readRelationships(archive, part) : new Map<string, XmlNode>();
  const data = child(slide, 'p:cSld');
  const shapeTree = child(data, 'p:spTree');
  if (part && !shapeTree) errors.push(`${slideLabel} is missing its slide shape tree in ${part}`);
  const background = solidColor(child(data, 'p:bg', 'p:bgPr')) ?? '#FFFFFF';
  const layers: string[] = [];
  for (const object of shapeTree?.children ?? []) {
    if (object.name === 'p:nvGrpSpPr' || object.name === 'p:grpSpPr' || object.name === 'p:extLst') continue;
    const graphic = child(object, 'a:graphic', 'a:graphicData');
    const table = child(graphic, 'a:tbl');
    const chart = child(graphic, 'c:chart');
    const shape = object.name === 'p:sp';
    const picture = object.name === 'p:pic';
    const kind = table ? 'table' : chart ? 'chart' : shape ? 'shape' : picture ? 'picture' : undefined;
    const name = attr(child(object, object.children[0]?.name ?? '', 'p:cNvPr'), 'name');
    const label = `${slideLabel} ${kind ?? object.name}${name ? ` ${JSON.stringify(name)}` : ''}`;
    if (!kind) {
      errors.push(`${label} is unsupported in the native preview`);
      continue;
    }
    const box = readBox(table || chart ? child(object, 'p:xfrm') : child(object, 'p:spPr', 'a:xfrm'));
    if (!box) {
      errors.push(`${label} has missing or invalid position or size`);
      continue;
    }
    auditBounds(box, label, errors);
    if (table) layers.push(renderTable(table, box, label, errors, warnings));
    else if (chart && part) {
      const target = resolvePart(relationships, part, attr(chart, 'r:id'), 'chart', label, errors);
      if (!target) continue;
      let chartXml: XmlNode | undefined;
      try {
        chartXml = await readXml(archive, target);
      } catch {
        errors.push(`${label} cannot read chart XML in ${target}`);
        continue;
      }
      if (chartXml) layers.push(renderDoughnut(chartXml, box, label, errors));
      else errors.push(`${label} refers to missing chart part ${target}`);
    } else if (shape) layers.push(renderShape(object, box, label, errors, warnings));
    else if (picture && part) {
      const blip = child(object, 'p:blipFill', 'a:blip');
      const target = resolvePart(relationships, part, attr(blip, 'r:embed') ?? attr(blip, 'r:link'), 'image', label, errors);
      if (target) layers.push(await renderPicture(archive, target, box, label, errors));
    }
  }
  return `<div class="slide" style="position:relative;width:1280px;height:720px;flex:none;background:${background};overflow:hidden;font-family:'PingFang SC','Hiragino Sans GB',sans-serif;">${layers.join('')}</div>`;
}

/** Audit the generated PPTX and return one self-contained preview fragment per slide. */
export async function verifyPptx(pptxPath: string): Promise<PptxVerificationReport> {
  const archive = await readBoundedPptxArchiveFile(pptxPath);
  const errors: string[] = [];
  const warnings: string[] = [];
  const slidesHtml: string[] = [];
  const presentationPart = 'ppt/presentation.xml';
  const presentation = await readXml(archive, presentationPart);
  if (!presentation) throw new Error('Invalid PPTX: missing ppt/presentation.xml');
  const size = child(presentation, 'p:sldSz');
  const slideWidthEmu = Math.max(0, integer(attr(size, 'cx')) ?? 0);
  const slideHeightEmu = Math.max(0, integer(attr(size, 'cy')) ?? 0);
  const slideSizeType = attr(size, 'type') ?? null;
  if (Math.abs(slideWidthEmu - EXACT_SLIDE_WIDTH_EMU) > 914 || Math.abs(slideHeightEmu - EXACT_SLIDE_HEIGHT_EMU) > 914) {
    errors.push(`PPTX slide size ${slideWidthEmu}x${slideHeightEmu} EMU differs from exact 16:9 (${EXACT_SLIDE_WIDTH_EMU}x${EXACT_SLIDE_HEIGHT_EMU})`);
  }

  const relationships = await readRelationships(archive, presentationPart);
  const slideIds = children(child(presentation, 'p:sldIdLst'), 'p:sldId');
  for (const [index, id] of slideIds.entries()) {
    const path = resolvePart(relationships, presentationPart, attr(id, 'r:id'), 'slide', `P${index + 1}`, errors);
    slidesHtml.push(await renderSlide(archive, path, index + 1, errors, warnings));
  }

  return PptxVerificationReportSchema.parse({
    slideCount: slidesHtml.length, slideWidthEmu, slideHeightEmu, slideSizeType, errors, warnings, slidesHtml,
  });
}
