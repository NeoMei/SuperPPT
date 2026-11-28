import { createHash } from 'node:crypto';
import { dumpChromeDom, SLIDE_HEIGHT_PX, SLIDE_WIDTH_PX, STATIC_HTML_CSP } from './chrome.js';
import { HtmlSlideLayoutSchema, type HtmlSlideLayout } from './schemas.js';
import { ICON_SPECS } from './svg-assets.js';

export { findChromeExecutable } from './chrome.js';

// The legacy JSON format describes the whole slide. Only an otherwise empty
// document can use it, so it cannot shadow a draft that needs DOM validation.
const SLIDE_JSON_SCRIPT_RE = /<script\s+type\s*=\s*(["'])application\/vnd\.superppt\.slide\+json\1\s*>([\s\S]*?)<\/script\s*>/i;
const SLIDE_JSON_PREFIX_RE = /^\s*(?:<!doctype\s+html>\s*)?(?:<html(?:\s+lang=["'][\w-]+["'])?\s*>\s*)?(?:<head\s*>\s*)?(?:<meta\s+charset=["']utf-8["']\s*\/?>\s*)?(?:<\/head\s*>\s*)?(?:<body\s*>\s*)?$/i;
const SLIDE_JSON_SUFFIX_RE = /^\s*(?:<\/head\s*>\s*)?(?:<body\s*>\s*)?(?:<\/body\s*>\s*)?(?:<\/html\s*>\s*)?$/i;

export function tryParseEmbeddedSlideLayout(htmlSource: string, fallbackId = 'slide-1'): HtmlSlideLayout | null {
  const match = SLIDE_JSON_SCRIPT_RE.exec(htmlSource);
  if (!match
    || !SLIDE_JSON_PREFIX_RE.test(htmlSource.slice(0, match.index))
    || !SLIDE_JSON_SUFFIX_RE.test(htmlSource.slice(match.index + match[0].length))) return null;
  const parsed = JSON.parse(match[2]!.trim()) as Record<string, unknown>;
  return validateLayout({ id: fallbackId, ...parsed });
}

const MOUNT_SCRIPT = String.raw`
function mountStaticHtml(html) {
  // The template owner document has no frame. Full-document parsing in this
  // context preserves head/body styles and keeps source nodes inert.
  const template = document.createElement('template');
  const source = template.content.ownerDocument.createElement('html');
  source.innerHTML = html;
  const htmlTag = /^\s*(?:(?:<!doctype\s+html\s*>|<!--[\s\S]*?-->)\s*)*<html(?=[\s>])((?:[^>"']|"[^"]*"|'[^']*')*)>/i.exec(html);
  if (htmlTag) template.innerHTML = '<div' + htmlTag[1] + '></div>';

  const elements = new Set((
    'div main section article aside header footer nav address h1 h2 h3 h4 h5 h6 hgroup p span ' +
    'strong b em i br code small cite abbr bdi bdo time blockquote ' +
    'ul ol li dl dt dd figure figcaption table thead tbody tfoot tr td th col colgroup'
  ).split(' '));
  const attributes = new Set(['id', 'class', 'style', 'lang', 'dir', 'title', 'role', 'hidden']);
  const tableAttributes = new Map([
    ['td', ['colspan', 'rowspan']], ['th', ['colspan', 'rowspan', 'scope']],
    ['col', ['span']], ['colgroup', ['span']],
  ]);

  function copyAttributes(from, to) {
    for (const { name, value } of from.attributes) {
      if (attributes.has(name) || name.startsWith('data-') || name.startsWith('aria-')
        || tableAttributes.get(from.localName)?.includes(name)) {
        to.setAttribute(name, value);
      } else {
        throw new Error('Unsupported HTML attribute ' + name + ' on <' + from.localName + '>');
      }
    }
  }

  function copyChildren(from, to) {
    for (const node of from.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        to.appendChild(document.createTextNode(node.data));
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = node.localName;
      if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
        throw new Error('Unsupported HTML element <' + tag + '>');
      }
      if (tag === 'meta' && node.attributes.length === 1 && node.hasAttribute('charset')) continue;
      if (tag === 'title' && to === head) continue;
      if (!elements.has(tag) && tag !== 'style') {
        throw new Error('Unsupported HTML element <' + tag + '>');
      }
      const child = document.createElement(tag);
      copyAttributes(node, child);
      if (tag === 'style') child.textContent = node.textContent;
      else copyChildren(node, child);
      to.appendChild(child);
    }
  }

  // Rebuild the allowlisted nodes off-document and mount only after validating
  // the entire tree. Source nodes and their browser-specific state stay inert.
  const head = document.createDocumentFragment();
  const body = document.createDocumentFragment();
  const headSource = source.querySelector(':scope > head');
  const bodySource = source.querySelector(':scope > body');
  if (headSource) {
    copyAttributes(headSource, document.head);
    copyChildren(headSource, head);
  }
  if (bodySource) {
    copyAttributes(bodySource, document.body);
    copyChildren(bodySource, body);
  }
  if (template.content.firstElementChild) copyAttributes(template.content.firstElementChild, document.documentElement);
  document.head.appendChild(head);
  document.body.appendChild(body);
}`;

const EXTRACTOR_SCRIPT = `
function extractLayout() {
  const PX_PER_IN = 96;
  const SLIDE_W = ${SLIDE_WIDTH_PX};
  const SLIDE_H = ${SLIDE_HEIGHT_PX};

  function toHex(cssColor) {
    if (!cssColor || cssColor === 'transparent' || cssColor === 'rgba(0, 0, 0, 0)') return null;
    const m = /rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([\\d.]+))?\\s*\\)/.exec(cssColor);
    if (!m) return null;
    if (m[4] !== undefined && parseFloat(m[4]) <= 0.01) return null;
    return '#' + [m[1], m[2], m[3]].map(v => Number(v).toString(16).padStart(2, '0')).join('').toUpperCase();
  }

  function pxToIn(px) { return Math.round((px / PX_PER_IN) * 10000) / 10000; }
  function pxToPt(px) { return Math.round((px * 72 / 96) * 100) / 100; }

  function primaryFont(fontFamily) {
    if (!fontFamily) return 'PingFang SC';
    const first = fontFamily.split(',')[0].trim().replace(/^['"]|['"]$/g, '');
    return first || 'PingFang SC';
  }

  function hasShadow(cs) {
    return Boolean(cs.boxShadow && cs.boxShadow !== 'none');
  }

  function parseAlign(textAlign) {
    if (textAlign === 'center') return 'center';
    if (textAlign === 'right' || textAlign === 'end') return 'right';
    if (textAlign === 'justify') return 'justify';
    return 'left';
  }

  function parseValign(cs) {
    if (cs.display === 'flex' || cs.display === 'inline-flex') {
      const jc = cs.flexDirection.startsWith('column') ? cs.justifyContent : cs.alignItems;
      if (jc === 'center') return 'middle';
      if (jc === 'flex-end' || jc === 'end') return 'bottom';
    }
    if (cs.verticalAlign === 'middle') return 'middle';
    if (cs.verticalAlign === 'bottom') return 'bottom';
    return 'top';
  }

  function extractParagraphs(el, defaultFont) {
    const paragraphs = [];
    const blockTags = new Set(['P', 'DIV', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
    function collectRuns(node, runs) {
      if (node.nodeType === Node.TEXT_NODE) {
        const raw = node.textContent || '';
        const text = raw.replace(/[ \\t\\r\\n]+/g, ' ');
        if (!text) return;
        const parent = node.parentElement || el;
        const cs = getComputedStyle(parent);
        const weight = parseInt(cs.fontWeight, 10);
        runs.push({
          text,
          fontSizePt: Math.max(6, pxToPt(parseFloat(cs.fontSize) || 15)),
          bold: !isNaN(weight) ? weight >= 600 : cs.fontWeight === 'bold',
          italic: cs.fontStyle === 'italic',
          color: toHex(cs.color) || '#1E293B',
          fontName: primaryFont(cs.fontFamily) || defaultFont,
        });
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        if (node.tagName === 'STYLE' || node.dataset.pptxIgnore === 'true') return;
        const cs = getComputedStyle(node);
        if (cs.display === 'none' || cs.visibility !== 'visible' || Number(cs.opacity) === 0) return;
        checkVisualStyle(node, cs);
        if (node.tagName === 'BR') {
          runs.push({ text: '\\n', fontSizePt: 11, bold: false, italic: false, color: '#1E293B', fontName: defaultFont });
          return;
        }
        for (const child of node.childNodes) collectRuns(child, runs);
      }
    }

    const children = contentChildren(el);
    const childBlocks = children.filter(c => blockTags.has(c.tagName));
    if (childBlocks.length > 0 && [...el.childNodes].every(n => n.nodeType !== Node.TEXT_NODE || !n.textContent.trim())) {
      if (childBlocks.length !== children.length) {
        throw new Error('Unsupported mixed inline and block content in <' + el.localName + '>');
      }
      for (const blk of childBlocks) {
        const cs = getComputedStyle(blk);
        const runs = [];
        collectRuns(blk, runs);
        if (runs.some(run => run.text.trim() || run.text === '\\n')) {
          const fs = parseFloat(cs.fontSize) || 15;
          const lh = parseFloat(cs.lineHeight);
          const lineSpacing = !isNaN(lh) && fs > 0 ? Math.max(1.0, Math.min(2.2, Math.round((lh / fs) * 100) / 100)) : 1.25;
          const spaceAfterPt = Math.max(0, pxToPt(parseFloat(cs.marginBottom) || 0));
          paragraphs.push({ runs, align: parseAlign(cs.textAlign), lineSpacing, spaceAfterPt });
        }
      }
    } else {
      const cs = getComputedStyle(el);
      const runs = [];
      collectRuns(el, runs);
      if (runs.some(run => run.text.trim() || run.text === '\\n')) {
        const fs = parseFloat(cs.fontSize) || 15;
        const lh = parseFloat(cs.lineHeight);
        const lineSpacing = !isNaN(lh) && fs > 0 ? Math.max(1.0, Math.min(2.2, Math.round((lh / fs) * 100) / 100)) : 1.25;
        paragraphs.push({ runs, align: parseAlign(cs.textAlign), lineSpacing, spaceAfterPt: 0 });
      }
    }
    return paragraphs;
  }

  const roots = document.querySelectorAll('[data-pptx-slide], .slide');
  if (roots.length > 1) throw new Error('Expected exactly one slide root, found ' + roots.length);
  const root = roots[0] || document.body;
  const rootRect = root.getBoundingClientRect();
  const rootCs = getComputedStyle(root);
  if (rootRect.width !== SLIDE_W || rootRect.height !== SLIDE_H) {
    throw new Error('Slide canvas must be exactly ' + SLIDE_W + '×' + SLIDE_H
      + ' CSS pixels, got ' + rootRect.width + '×' + rootRect.height);
  }
  for (let container = root; container; container = container.parentElement) {
    const cs = getComputedStyle(container);
    if (cs.visibility !== 'visible' || Number(cs.opacity) === 0 || container.dataset.pptxIgnore === 'true') {
      throw new Error('Slide canvas must be visible');
    }
  }
  const bgHex = toHex(rootCs.backgroundColor) || toHex(getComputedStyle(document.body).backgroundColor) || '#F7F9FC';
  const defaultFont = primaryFont(rootCs.fontFamily);
  const elements = [];

  function boxOf(el) {
    const r = el.getBoundingClientRect();
    return {
      xIn: pxToIn(r.left - rootRect.left),
      yIn: pxToIn(r.top - rootRect.top),
      wIn: Math.max(0.01, pxToIn(r.width)),
      hIn: Math.max(0.01, pxToIn(r.height)),
      rect: r,
    };
  }

  const markerAttributes = ['data-pptx-bg', 'data-pptx-icon', 'data-pptx-shape', 'data-pptx-chart'];
  const markerSelector = markerAttributes.map(name => '[' + name + ']').join(',');
  const inlineTags = new Set(['SPAN', 'STRONG', 'B', 'EM', 'I', 'BR', 'CODE', 'SMALL', 'CITE', 'ABBR', 'TIME', 'BDI', 'BDO']);
  const directions = new Map([['right-arrow', 'right'], ['up-arrow', 'up'], ['down-arrow', 'down'], ['left-arrow', 'left']]);
  const chartKinds = new Set(['doughnut', 'stacked-bar', 'bar-chart']);

  function contentChildren(el) {
    return [...el.children].filter(child => child.tagName !== 'STYLE' && child.dataset.pptxIgnore !== 'true');
  }

  function checkVisualStyle(el, cs) {
    if (cs.backgroundImage !== 'none') {
      throw new Error('Unsupported CSS background-image on <' + el.localName + '>');
    }
    for (const pseudo of ['::before', '::after']) {
      const content = getComputedStyle(el, pseudo).content;
      if (content !== 'none' && content !== 'normal') {
        throw new Error('Unsupported CSS generated content ' + pseudo + ' on <' + el.localName + '>');
      }
    }
    if (cs.display === 'list-item' && (cs.listStyleType !== 'none' || cs.listStyleImage !== 'none')) {
      throw new Error('Unsupported CSS list marker on <' + el.localName + '>; use editable text or list-style: none');
    }
  }

  function chartArray(el, name) {
    const chart = el.dataset.pptxChart;
    const source = el.getAttribute(name);
    let items;
    try {
      if (source !== null) items = JSON.parse(source);
    } catch {
      throw new Error(chart + ' ' + name + ' must be a valid JSON array');
    }
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error(chart + ' requires a non-empty JSON array in ' + name);
    }
    return items;
  }

  function walk(el) {
    if (el.nodeType !== Node.ELEMENT_NODE) return;
    if (el.tagName === 'STYLE' || el.dataset.pptxIgnore === 'true') return;
    const markers = markerAttributes.filter(name => el.hasAttribute(name));
    if (markers.length > 1) throw new Error('Conflicting PPTX markers on <' + el.localName + '>');
    const marker = markers[0];
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility !== 'visible' || Number(cs.opacity) === 0) {
      if (marker || el.querySelector(markerSelector)) throw new Error('Hidden PPTX element in <' + el.localName + '>');
      return;
    }

    if (marker) {
      if (el === root || el.children.length || el.textContent.trim()) {
        throw new Error(marker + ' must be an empty element inside the slide');
      }
      if (marker === 'data-pptx-bg') {
        if (el.dataset.pptxBg !== 'cover') throw new Error('Unsupported data-pptx-bg: ' + el.dataset.pptxBg);
        elements.push({ kind: 'cover-bg', paletteId: el.dataset.palette ?? 'mid' });
        return;
      }
    }

    const box = boxOf(el);
    const measurable = box.rect.width > 0 && box.rect.height > 0;
    if (marker && !measurable) {
      throw new Error(marker + ' (' + el.getAttribute(marker) + ') requires a measurable width and height');
    }

    if (marker === 'data-pptx-icon') {
      const sizeIn = Math.min(box.wIn, box.hIn);
      elements.push({
        kind: 'icon',
        xIn: box.xIn,
        yIn: box.yIn,
        sizeIn: Math.max(0.15, sizeIn),
        iconName: el.dataset.pptxIcon,
        ...(el.dataset.iconBg ? { bgColor: el.dataset.iconBg } : {}),
        ...(el.dataset.iconStroke ? { strokeColor: el.dataset.iconStroke } : {}),
      });
      return;
    }

    if (marker === 'data-pptx-shape') {
      const direction = directions.get(el.dataset.pptxShape);
      if (!direction) throw new Error('Unsupported data-pptx-shape: ' + el.dataset.pptxShape);
      elements.push({
        kind: 'arrow',
        xIn: box.xIn, yIn: box.yIn, wIn: box.wIn, hIn: box.hIn,
        direction,
        fillColor: el.dataset.color || toHex(cs.backgroundColor) || toHex(cs.color) || '#0D9488',
      });
      return;
    }

    if (marker === 'data-pptx-chart' && !chartKinds.has(el.dataset.pptxChart)) {
      throw new Error('Unsupported data-pptx-chart: ' + el.dataset.pptxChart);
    }
    if (el.dataset.pptxChart === 'doughnut') {
      const categories = chartArray(el, 'data-categories');
      const values = chartArray(el, 'data-values');
      const colors = chartArray(el, 'data-colors');
      const size = Math.min(box.wIn, box.hIn);
      elements.push({
        kind: 'doughnut',
        xIn: box.xIn, yIn: box.yIn, wIn: size, hIn: size,
        categories, values, colors,
        holeSizePct: Number(el.dataset.holeSize ?? 62),
        centerBig: el.dataset.centerBig || '',
        centerSub: el.dataset.centerSub || '',
        centerBigColor: el.dataset.centerBigColor || '#0F294A',
        centerSubColor: el.dataset.centerSubColor || '#475569',
      });
      return;
    }

    if (el.dataset.pptxChart === 'stacked-bar') {
      elements.push({
        kind: 'stacked-bar',
        xIn: box.xIn, yIn: box.yIn, wIn: box.wIn, hIn: box.hIn,
        segments: chartArray(el, 'data-segments'),
        gapIn: Number(el.dataset.gapIn ?? 0.06),
        fontSizePt: Number(el.dataset.fontSizePt ?? 13.5),
        radiusIn: Number(el.dataset.radiusIn ?? 0.07),
      });
      return;
    }

    if (el.dataset.pptxChart === 'bar-chart') {
      elements.push({
        kind: 'bar-chart',
        xIn: box.xIn, yIn: box.yIn, wIn: box.wIn, hIn: box.hIn,
        orientation: el.dataset.orientation ?? 'horizontal',
        items: chartArray(el, 'data-items'),
        ...(el.dataset.maxValue !== undefined ? { maxValue: Number(el.dataset.maxValue) } : {}),
        labelColor: el.dataset.labelColor || '#1E293B',
        valueColor: el.dataset.valueColor || '#0F294A',
      });
      return;
    }

    checkVisualStyle(el, cs);

    if (el.tagName === 'TABLE') {
      if (el.querySelector('table, ' + markerSelector)) {
        throw new Error('Unsupported nested table or PPTX marker inside <table>');
      }
      const trs = [...el.rows];
      if (!trs.length || !measurable) throw new Error('Table requires rows and a measurable width and height');
      const firstCells = [...trs[0].cells];
      const colWidthsIn = firstCells.map(cell => Math.max(0.2, pxToIn(cell.getBoundingClientRect().width)));
      const rowHeightsIn = trs.map(tr => Math.max(0.2, pxToIn(tr.getBoundingClientRect().height)));
      const rows = trs.map(tr => [...tr.cells].map(td => {
        const tcs = getComputedStyle(td);
        const paras = extractParagraphs(td, defaultFont);
        return {
          paragraphs: paras.length ? paras : [{ runs: [{ text: ' ', fontSizePt: 10.5, bold: false, italic: false, color: '#1E293B', fontName: defaultFont }], align: 'left', lineSpacing: 1.2, spaceAfterPt: 0 }],
          fillColor: toHex(tcs.backgroundColor) || '#FFFFFF',
          borderColor: toHex(tcs.borderBottomColor) || '#E2E8F0',
          valign: 'middle',
          ...(td.colSpan > 1 ? { colSpan: td.colSpan } : {}),
          ...(td.rowSpan > 1 ? { rowSpan: td.rowSpan } : {}),
        };
      }));
      elements.push({ kind: 'table', xIn: box.xIn, yIn: box.yIn, wIn: box.wIn, hIn: box.hIn, colWidthsIn, rowHeightsIn, rows });
      return;
    }

    const fillColor = toHex(cs.backgroundColor);
    const borderWidthPx = parseFloat(cs.borderTopWidth) || parseFloat(cs.borderLeftWidth) || 0;
    const borderColor = borderWidthPx > 0 ? (toHex(cs.borderTopColor) || toHex(cs.borderLeftColor)) : null;
    const radiusPx = parseFloat(cs.borderTopLeftRadius) || 0;
    const shadow = hasShadow(cs);
    const isVisualBox = Boolean(fillColor || (borderColor && borderWidthPx > 0) || shadow);

    const children = contentChildren(el);
    const isInlineOnly = children.every(function isSimpleInline(child) {
      const style = getComputedStyle(child);
      return inlineTags.has(child.tagName) && (style.display === 'inline' || style.display === 'none')
        && style.position === 'static' && !child.matches(markerSelector)
        && contentChildren(child).every(isSimpleInline);
    });
    const directText = [...el.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.data.trim());
    if (!isInlineOnly && directText) {
      throw new Error('Unsupported mixed text and layout elements in <' + el.localName + '>; wrap direct text in a separate element');
    }

    if (isInlineOnly && el.textContent.trim()) {
      const paragraphs = extractParagraphs(el, defaultFont);
      if (paragraphs.length) {
        if (!measurable) throw new Error('Text in <' + el.localName + '> requires a measurable width and height');
        elements.push({
          kind: 'text',
          xIn: box.xIn, yIn: box.yIn, wIn: box.wIn, hIn: box.hIn,
          paragraphs,
          valign: parseValign(cs),
          marginLIn: pxToIn(parseFloat(cs.paddingLeft) || 0),
          marginRIn: pxToIn(parseFloat(cs.paddingRight) || 0),
          marginTIn: pxToIn(parseFloat(cs.paddingTop) || 0),
          marginBIn: pxToIn(parseFloat(cs.paddingBottom) || 0),
          fillColor,
          borderColor,
          borderPt: pxToPt(borderWidthPx),
          rounded: radiusPx >= 1,
          radiusIn: pxToIn(radiusPx),
          shadow,
          wordWrap: cs.whiteSpace !== 'nowrap',
        });
      }
      return;
    }

    if (el !== root && measurable && isVisualBox) {
      elements.push({
        kind: 'rect',
        xIn: box.xIn, yIn: box.yIn, wIn: box.wIn, hIn: box.hIn,
        fillColor,
        borderColor,
        borderPt: pxToPt(borderWidthPx),
        rounded: radiusPx >= 1,
        radiusIn: pxToIn(radiusPx),
        shadow,
      });
    }

    for (const child of children) walk(child);
  }

  walk(root);
  return {
    id: root.dataset.slideId || 'slide-1',
    backgroundColor: bgHex,
    fontName: defaultFont,
    elements,
  };
}`;

function validateLayout(raw: Record<string, unknown>): HtmlSlideLayout {
  if (Array.isArray(raw.elements) && raw.elements.some(element =>
    element && typeof element === 'object' && Object.hasOwn(element, 'svgMarkup'),
  )) {
    throw new Error('Custom SVG is unsupported. Use a built-in icon or cover.');
  }
  const layout = HtmlSlideLayoutSchema.parse(raw);
  for (const element of layout.elements) {
    if (element.kind === 'icon' && !Object.hasOwn(ICON_SPECS, element.iconName ?? '')) {
      throw new Error(`Unknown built-in icon: ${element.iconName ?? ''}`);
    }
  }
  return layout;
}

function buildExtractorPage(htmlSource: string): string {
  // Only base64 source is interpolated into the trusted script. Hash the exact
  // script so CSP authorizes it alone, with no permission for draft code.
  const encoded = Buffer.from(htmlSource, 'utf8').toString('base64');
  const script = `
(() => {
  ${MOUNT_SCRIPT}
  ${EXTRACTOR_SCRIPT}
  let result;
  try {
    document.currentScript.remove();
    const bytes = Uint8Array.from(atob('${encoded}'), char => char.charCodeAt(0));
    mountStaticHtml(new TextDecoder().decode(bytes));
    result = { layout: extractLayout() };
  } catch (error) {
    result = { error: error.message };
  }
  const out = document.createElement('script');
  out.id = '__superppt_layout__';
  out.type = 'application/json';
  out.textContent = JSON.stringify(result).replaceAll('<', '\\\\u003c');
  // Return only the trusted payload in the serialized document.
  document.head.replaceChildren();
  document.body.replaceChildren(out);
})();
`;
  const hash = createHash('sha256').update(script).digest('base64');
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${STATIC_HTML_CSP}; script-src 'sha256-${hash}'">
</head><body><script>${script}</script></body></html>`;
}

export async function extractSlideLayoutFromHtml(
  htmlSource: string,
  options: { slideId?: string; chromePath?: string } = {},
): Promise<HtmlSlideLayout> {
  const slideId = options.slideId ?? 'slide-1';
  const embedded = tryParseEmbeddedSlideLayout(htmlSource, slideId);
  if (embedded) return embedded;

  const stdout = await dumpChromeDom(buildExtractorPage(htmlSource), options.chromePath);
  const match = /<script id="__superppt_layout__" type="application\/json">([\s\S]*?)<\/script>/.exec(stdout);
  if (!match) {
    throw new Error('Chrome DOM extractor did not produce a slide layout');
  }
  const result = JSON.parse(match[1]!) as { layout?: Record<string, unknown>; error?: string };
  if (result.error) throw new Error(result.error);
  return validateLayout({ ...result.layout, id: slideId });
}
