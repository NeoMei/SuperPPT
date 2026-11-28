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
    'strong b em i br pre code small cite abbr bdi bdo time blockquote ' +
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
    if (!m) throw new Error('Unsupported CSS color ' + cssColor + '; use an sRGB color');
    const alpha = Number(m[4] ?? 1);
    if (alpha === 0) return null;
    if (alpha !== 1) throw new Error('Unsupported translucent CSS color ' + cssColor + '; use a solid color');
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

  function flexAlignment(cs, horizontal) {
    if (cs.display !== 'flex' && cs.display !== 'inline-flex') return null;
    const column = cs.flexDirection.startsWith('column');
    const mainAxis = horizontal ? !column : column;
    // Chrome can serialize flex-start/end using their flow-start/end aliases.
    const value = (mainAxis ? cs.justifyContent : cs.alignItems)
      .replace(/^(?:safe|unsafe) /, '').replace(/^flow-/, 'flex-');
    if (value === 'center') return 'center';
    if (value === 'left') return 'start';
    if (value === 'right') return 'end';
    if (!['start', 'end', 'self-start', 'self-end', 'flex-start', 'flex-end'].includes(value)) return null;
    const rtl = horizontal && cs.direction === 'rtl';
    const reverse = value.startsWith('flex-') && mainAxis && cs.flexDirection.endsWith('-reverse');
    const atEnd = value.endsWith('end') !== (rtl !== reverse);
    return atEnd ? 'end' : 'start';
  }

  function parseAlign(cs) {
    const flex = flexAlignment(cs, true);
    if (flex) return flex === 'start' ? 'left' : flex === 'end' ? 'right' : 'center';
    const { textAlign, direction } = cs;
    if (textAlign === 'center') return 'center';
    if (textAlign === 'right' || (textAlign === 'end' && direction !== 'rtl')
      || (textAlign === 'start' && direction === 'rtl')) return 'right';
    if (textAlign === 'justify') return 'justify';
    return 'left';
  }

  function parseValign(cs) {
    const flex = flexAlignment(cs, false);
    if (flex) return flex === 'center' ? 'middle' : flex === 'end' ? 'bottom' : 'top';
    if (cs.verticalAlign === 'middle') return 'middle';
    if (cs.verticalAlign === 'bottom') return 'bottom';
    return 'top';
  }

  const blockTags = new Set(['P', 'DIV', 'LI', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

  function whitespaceMode(cs) {
    if (cs.whiteSpaceCollapse) return cs.whiteSpaceCollapse;
    if (cs.whiteSpace === 'pre' || cs.whiteSpace === 'pre-wrap') return 'preserve';
    if (cs.whiteSpace === 'pre-line') return 'preserve-breaks';
    return cs.whiteSpace === 'break-spaces' ? 'break-spaces' : 'collapse';
  }

  function hasDirectText(el, cs) {
    const mode = whitespaceMode(cs);
    const collapsible = mode === 'collapse' ? /^[ \\t\\r\\n]*$/ : /^[ \\t]*$/;
    return [...el.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.data.length > 0
      && (mode === 'preserve' || mode === 'break-spaces' || !collapsible.test(node.data)));
  }

  function collectRuns(el, defaultFont) {
    const runs = [];
    let lastStyle;
    let pendingSpace;
    let lineHasText = false;

    function textStyle(cs, color) {
      const weight = parseInt(cs.fontWeight, 10);
      return {
        fontSizePt: Math.max(6, pxToPt(parseFloat(cs.fontSize) || 15)),
        bold: !isNaN(weight) ? weight >= 600 : cs.fontWeight === 'bold',
        italic: cs.fontStyle === 'italic',
        color,
        fontName: primaryFont(cs.fontFamily) || defaultFont,
      };
    }

    function append(style, text) {
      if (!text) return;
      if (style === lastStyle) runs[runs.length - 1].text += text;
      else runs.push({ ...style, text });
      lastStyle = style;
      lineHasText = !text.endsWith('\\n');
    }

    function flushSpace() {
      if (pendingSpace && lineHasText) append(pendingSpace, ' ');
      pendingSpace = undefined;
    }

    function lineBreak(style) {
      pendingSpace = undefined;
      append(style, '\\n');
    }

    function visit(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        const cs = getComputedStyle(node.parentElement || el);
        if (cs.visibility !== 'visible') return;
        const color = toHex(cs.color);
        if (color === null) return;
        const style = textStyle(cs, color);
        const mode = whitespaceMode(cs);
        const text = node.data.replace(/\\r\\n?/g, '\\n');
        if (mode === 'preserve' || mode === 'break-spaces') {
          if (text.startsWith('\\n')) pendingSpace = undefined;
          flushSpace();
          append(style, text);
        } else {
          const tokens = mode === 'preserve-breaks'
            ? /\\n|[ \\t]+|[^ \\t\\n]+/g
            : /[ \\t\\n]+|[^ \\t\\n]+/g;
          for (const token of text.match(tokens) || []) {
            if (mode === 'preserve-breaks' && token === '\\n') lineBreak(style);
            else if (/^[ \\t\\n]/.test(token)) pendingSpace ??= style;
            else {
              flushSpace();
              append(style, token);
            }
          }
        }
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        if (node.tagName === 'STYLE' || node.dataset.pptxIgnore === 'true') return;
        const cs = getComputedStyle(node);
        if (isSuppressed(cs)) return;
        if (cs.visibility === 'visible') {
          checkVisualStyle(node, cs);
          if (node !== el) assertUnpaintedTextDescendant(node, cs);
          if (node.tagName === 'BR') {
            lineBreak(textStyle(cs, toHex(cs.color) || '#1E293B'));
            return;
          }
        }
        for (const child of node.childNodes) visit(child);
      }
    }

    visit(el);
    return runs;
  }

  function extractParagraphs(el, defaultFont) {
    const paragraphs = [];
    function extractBlock(block) {
      const style = getComputedStyle(block);
      if (isSuppressed(style)) return;
      if (block !== el && style.visibility === 'visible') assertUnpaintedTextDescendant(block, style);
      const children = contentChildren(block).filter(child => !isSuppressed(getComputedStyle(child)));
      const childBlocks = children.filter(child => blockTags.has(child.tagName) || getComputedStyle(child).display !== 'inline');
      if (childBlocks.length) {
        if (childBlocks.length !== children.length || (style.visibility === 'visible' && hasDirectText(block, style))) {
          throw new Error('Unsupported mixed inline and block content in <' + block.localName + '>');
        }
        for (const child of childBlocks) extractBlock(child);
        return;
      }
      const runs = collectRuns(block, defaultFont);
      if (!runs.length) return;
      const fontSize = parseFloat(style.fontSize) || 15;
      const lineHeight = parseFloat(style.lineHeight);
      const lineSpacing = Number.isFinite(lineHeight)
        ? Math.max(1.0, Math.min(2.2, Math.round((lineHeight / fontSize) * 100) / 100)) : 1.25;
      const spaceAfterPt = block === el ? 0 : Math.max(0, pxToPt(parseFloat(style.marginBottom) || 0));
      paragraphs.push({ runs, align: parseAlign(style), lineSpacing, spaceAfterPt });
    }
    extractBlock(el);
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
    if ((container === root && cs.visibility !== 'visible') || isSuppressed(cs) || container.dataset.pptxIgnore === 'true') {
      throw new Error('Slide canvas must be visible');
    }
    if (container !== root) {
      validateLayoutStyle(container, cs);
      const bounds = container.getBoundingClientRect();
      if ((cs.overflowX !== 'visible' && (rootRect.left < bounds.left || rootRect.right > bounds.right))
        || (cs.overflowY !== 'visible' && (rootRect.top < bounds.top || rootRect.bottom > bounds.bottom))) {
        throw new Error('Unsupported CSS overflow clipping the slide canvas on <' + container.localName + '>');
      }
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

  function isSuppressed(cs) {
    return cs.display === 'none' || Number(cs.opacity) === 0;
  }

  function validateLayoutStyle(el, cs) {
    if (cs.textDecorationLine !== 'none') {
      throw new Error('Unsupported CSS text-decoration on <' + el.localName + '>; express the distinction in the text');
    }
    const stackingProperties = [
      ['z-index', cs.zIndex !== 'auto'],
      ['position', cs.position === 'fixed' || cs.position === 'sticky'],
      ['opacity', Number(cs.opacity) < 1],
      ['mix-blend-mode', cs.mixBlendMode !== 'normal'],
      ['isolation', cs.isolation === 'isolate'],
      ['contain', /\\b(?:layout|paint|strict|content)\\b/.test(cs.contain)],
      ['container-type', /\\b(?:size|inline-size)\\b/.test(cs.containerType)],
    ];
    for (const name of ['transform', 'translate', 'rotate', 'scale', 'filter', 'backdrop-filter', 'perspective',
      'clip-path', 'mask-image', 'mask-border-source']) {
      const value = cs.getPropertyValue(name);
      stackingProperties.push([name, value && value !== 'none']);
    }
    const willChange = cs.willChange.split(',').map(property => property.trim());
    const unsupported = stackingProperties.find(([, active]) => active)?.[0]
      || (stackingProperties.some(([name]) => willChange.includes(name)) ? 'will-change' : null)
      || (cs.order !== '0' ? 'order' : null);
    if (unsupported) {
      throw new Error('Unsupported CSS stacking property ' + unsupported + ' on <' + el.localName
        + '>; use HTML source order for slide layers');
    }
  }

  function validateLayoutTree(el) {
    const cs = getComputedStyle(el);
    if (isSuppressed(cs)) return;
    validateLayoutStyle(el, cs);
    if (el !== root && (cs.overflowX !== 'visible' || cs.overflowY !== 'visible')
      && (el.childElementCount || hasDirectText(el, cs))) {
      throw new Error('Unsupported CSS overflow on <' + el.localName + '>; keep clipping on the slide canvas');
    }
    for (const child of contentChildren(el)) validateLayoutTree(child);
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

  const borderSides = ['Top', 'Right', 'Bottom', 'Left'];

  function visibleBorders(cs) {
    return borderSides.flatMap(side => {
      const width = parseFloat(cs['border' + side + 'Width']);
      const color = width > 0 ? toHex(cs['border' + side + 'Color']) : null;
      return color ? [{ side, width, color, style: cs['border' + side + 'Style'] }] : [];
    });
  }

  function assertUnpaintedTextDescendant(el, cs) {
    if (toHex(cs.backgroundColor) || visibleBorders(cs).length || hasShadow(cs)) {
      throw new Error('Unsupported painted text descendant <' + el.localName + '>; use a separate shape');
    }
  }

  function addDivider(box, border) {
    if (!border) return;
    const width = pxToIn(border.width);
    const horizontal = border.side === 'Top' || border.side === 'Bottom';
    elements.push({
      kind: 'rect',
      xIn: border.side === 'Right' ? box.xIn + box.wIn - width : box.xIn,
      yIn: border.side === 'Bottom' ? box.yIn + box.hIn - width : box.yIn,
      wIn: horizontal ? box.wIn : width,
      hIn: horizontal ? width : box.hIn,
      fillColor: border.color,
    });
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

  function measureTableGrid(el, trs, rect, css) {
    const maxColumns = 30;
    const occupiedUntil = [];
    const edges = [];
    if (css.direction !== 'ltr') throw new Error('Unsupported RTL table; use left-to-right column order');
    let columnCount = 0;
    let groupEnd = 0;

    function measure(cell, startColumn, endColumn, fallback = false) {
      const bounds = cell.getBoundingClientRect();
      if (bounds.width <= 0) {
        if (fallback) return;
        throw new Error('Table cells must have a measurable width');
      }
      const start = edges[startColumn] ??= {};
      const end = edges[endColumn] ??= {};
      const left = bounds.left - rect.left;
      const right = bounds.right - rect.left;
      if (!fallback || start.left === undefined) start.left = left;
      if (!fallback || end.right === undefined) end.right = right;
    }

    const rows = trs.map((tr, rowIndex) => {
      if (rowIndex === groupEnd) {
        groupEnd = rowIndex + 1;
        while (trs[groupEnd]?.parentElement === tr.parentElement) groupEnd += 1;
      }
      let startColumn = 0;
      const cells = [...tr.cells].map(td => {
        while (occupiedUntil[startColumn] > rowIndex) startColumn += 1;
        const endColumn = startColumn + td.colSpan;
        if (endColumn > maxColumns) throw new Error('Table supports at most ' + maxColumns + ' logical columns');
        const rowsRemaining = groupEnd - rowIndex;
        const rowSpan = td.rowSpan === 0 ? rowsRemaining : Math.min(td.rowSpan, rowsRemaining);
        for (let column = startColumn; column < endColumn; column += 1) {
          if (occupiedUntil[column] > rowIndex) throw new Error('Overlapping table cell spans are unsupported');
          occupiedUntil[column] = rowIndex + rowSpan;
        }
        measure(td, startColumn, endColumn);
        startColumn = endColumn;
        return { td, rowSpan };
      });
      while (occupiedUntil[startColumn] > rowIndex) startColumn += 1;
      columnCount = Math.max(columnCount, startColumn);
      const trailingSpans = occupiedUntil.slice(startColumn).map(end => end > rowIndex);
      return { cells, endColumn: startColumn, trailingSpans };
    });

    let definedColumns = 0;
    for (const col of el.querySelectorAll('col, colgroup')) {
      if (col.tagName === 'COLGROUP' && col.children.length) continue;
      const endColumn = definedColumns + col.span;
      if (endColumn > maxColumns) throw new Error('Table supports at most ' + maxColumns + ' logical columns');
      measure(col, definedColumns, endColumn, true);
      definedColumns = endColumn;
    }
    columnCount = Math.max(columnCount, definedColumns);
    if (!columnCount) throw new Error('Table requires cells in a logical column grid');

    // For separate borders the two adjacent edges enclose the cell spacing.
    // Place grid boundaries in the middle so the native grid fills the table.
    const halfGap = css.borderCollapse === 'separate' ? (parseFloat(css.borderSpacing) || 0) / 2 : 0;
    const boundaries = [0];
    for (let column = 1; column < columnCount; column += 1) {
      const { left, right } = edges[column] || {};
      if (left !== undefined && right !== undefined) boundaries[column] = (left + right) / 2;
      else if (left !== undefined) boundaries[column] = left - halfGap;
      else if (right !== undefined) boundaries[column] = right + halfGap;
    }
    boundaries[columnCount] = rect.width;

    const colWidthsIn = [];
    let previous = 0;
    for (let column = 1; column <= columnCount; column += 1) {
      if (boundaries[column] === undefined) continue;
      // A column spanned in every row has no visible boundary to measure.
      const count = column - previous;
      const width = pxToIn((boundaries[column] - boundaries[previous]) / count);
      if (width <= 0) throw new Error('Table requires increasing logical column boundaries');
      for (let missing = 0; missing < count; missing += 1) colWidthsIn.push(width);
      previous = column;
    }
    return { rows, colWidthsIn };
  }

  function tableCellBorders(cs) {
    const visible = visibleBorders(cs);
    if (visible.some(border => border.style !== 'solid')) {
      throw new Error('Unsupported CSS table cell border style; use solid borders');
    }
    return borderSides.map(side => {
      const border = visible.find(border => border.side === side);
      return border ? { widthPt: pxToPt(border.width), color: border.color } : null;
    });
  }

  function tableFill(element, table) {
    for (let layer = element; layer; layer = layer.parentElement) {
      const style = getComputedStyle(layer);
      if (style.visibility === 'visible') {
        const color = toHex(style.backgroundColor);
        if (color) return color;
      }
      if (layer === table) break;
    }
    return null;
  }

  function walk(el) {
    if (el.nodeType !== Node.ELEMENT_NODE) return;
    if (el.tagName === 'STYLE' || el.dataset.pptxIgnore === 'true') return;
    const markers = markerAttributes.filter(name => el.hasAttribute(name));
    if (markers.length > 1) throw new Error('Conflicting PPTX markers on <' + el.localName + '>');
    const marker = markers[0];
    const cs = getComputedStyle(el);
    if (isSuppressed(cs)) {
      if (marker || el.querySelector(markerSelector)) throw new Error('Hidden PPTX element in <' + el.localName + '>');
      return;
    }
    if (cs.visibility !== 'visible') {
      if (marker) throw new Error('Hidden PPTX element in <' + el.localName + '>');
      if (el.tagName === 'TABLE' && [...el.querySelectorAll('td, th')].some(cell =>
        getComputedStyle(cell).visibility === 'visible')) {
        throw new Error('Unsupported visible cells inside a hidden table');
      }
      for (const child of contentChildren(el)) walk(child);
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
      const grid = measureTableGrid(el, trs, box.rect, cs);
      const { colWidthsIn } = grid;
      const rowHeightsIn = trs.map(tr => Math.max(0.2, pxToIn(tr.getBoundingClientRect().height)));
      const rows = grid.rows.map(({ cells, endColumn, trailingSpans }, index) => {
        const row = cells.map(({ td, rowSpan }) => {
          const tcs = getComputedStyle(td);
          return {
            paragraphs: extractParagraphs(td, defaultFont),
            fillColor: tableFill(td, el),
            borders: tableCellBorders(tcs),
            valign: parseValign(tcs),
            paddingPt: borderSides.map(side => pxToPt(parseFloat(tcs['padding' + side]) || 0)),
            ...(td.colSpan > 1 ? { colSpan: td.colSpan } : {}),
            ...(rowSpan > 1 ? { rowSpan } : {}),
          };
        });
        // The native writer expects a complete grid after applying row spans.
        for (let column = endColumn; column < colWidthsIn.length; column += 1) {
          if (trailingSpans[column - endColumn]) continue;
          row.push({ paragraphs: [], fillColor: tableFill(trs[index], el), borders: [null, null, null, null], paddingPt: [0, 0, 0, 0], valign: 'middle' });
        }
        return row;
      });
      elements.push({ kind: 'table', xIn: box.xIn, yIn: box.yIn, wIn: box.wIn, hIn: box.hIn, colWidthsIn, rowHeightsIn, rows });
      return;
    }

    const fillColor = toHex(cs.backgroundColor);
    const radiusPx = parseFloat(cs.borderTopLeftRadius) || 0;
    const borders = visibleBorders(cs);
    const uniformBorder = borders.length === 4
      && borders.every(border => border.width === borders[0].width && border.color === borders[0].color);
    if (borders.some(border => border.style !== 'solid')
      || (borders.length && !uniformBorder && (borders.length !== 1 || radiusPx > 0))) {
      throw new Error('Unsupported CSS border on <' + el.localName + '>; use a uniform solid border or a straight divider');
    }
    const divider = borders.length === 1 ? borders[0] : null;
    const borderColor = uniformBorder ? borders[0].color : null;
    const borderPt = uniformBorder ? pxToPt(borders[0].width) : 0;
    const shadow = hasShadow(cs);
    const isVisualBox = Boolean(fillColor || borderColor || shadow);

    const children = contentChildren(el);
    const isInlineOnly = children.every(function isSimpleInline(child) {
      const style = getComputedStyle(child);
      return inlineTags.has(child.tagName) && (style.display === 'inline' || style.display === 'none')
        && style.position === 'static' && !child.matches(markerSelector)
        && contentChildren(child).every(isSimpleInline);
    });
    const inset = side => pxToIn((parseFloat(cs['padding' + side]) || 0)
      + (parseFloat(cs['border' + side + 'Width']) || 0));
    const directText = hasDirectText(el, cs);
    if (!isInlineOnly && directText) {
      throw new Error('Unsupported mixed text and layout elements in <' + el.localName + '>; wrap direct text in a separate element');
    }

    if (isInlineOnly) {
      const paragraphs = extractParagraphs(el, defaultFont);
      if (paragraphs.length) {
        if (!measurable) throw new Error('Text in <' + el.localName + '> requires a measurable width and height');
        elements.push({
          kind: 'text',
          xIn: box.xIn, yIn: box.yIn, wIn: box.wIn, hIn: box.hIn,
          paragraphs,
          valign: parseValign(cs),
          marginLIn: inset('Left'),
          marginRIn: inset('Right'),
          marginTIn: inset('Top'),
          marginBIn: inset('Bottom'),
          fillColor,
          borderColor,
          borderPt,
          rounded: radiusPx >= 1,
          radiusIn: pxToIn(radiusPx),
          shadow,
          wordWrap: cs.textWrapMode !== 'nowrap' && cs.whiteSpace !== 'nowrap' && cs.whiteSpace !== 'pre',
        });
        addDivider(box, divider);
        return;
      }
    }

    if (el !== root && measurable && isVisualBox) {
      elements.push({
        kind: 'rect',
        xIn: box.xIn, yIn: box.yIn, wIn: box.wIn, hIn: box.hIn,
        fillColor,
        borderColor,
        borderPt,
        rounded: radiusPx >= 1,
        radiusIn: pxToIn(radiusPx),
        shadow,
      });
    }

    addDivider(box, divider);
    for (const child of children) walk(child);
  }

  validateLayoutTree(root);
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
