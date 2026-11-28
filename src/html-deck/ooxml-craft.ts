import { writeFile } from 'node:fs/promises';
import { readBoundedPptxArchiveFile } from '../deck-revisions/archive.js';

export const EXACT_SLIDE_WIDTH_EMU = 12192000;
export const EXACT_SLIDE_HEIGHT_EMU = 6858000;

export type RoundRectAdjustment = {
  objectName: string;
  wIn: number;
  hIn: number;
  radiusIn: number;
};

export type ShapeCraftMetadata = {
  fontName: string;
  roundRects: RoundRectAdjustment[];
  shadowObjectNames: string[];
  zeroMarginObjectNames: string[];
};

const xmlEscape = (value: string): string =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export function computeNormalizedRoundRectAdj(wIn: number, hIn: number, radiusIn: number): number {
  const minDim = Math.max(Math.min(wIn, hIn), 0.1);
  const ratio = Math.min(0.45, Math.max(0, radiusIn / minDim));
  return Math.round(ratio * 100000);
}

/**
 * Ensures every <a:rPr> carries explicit East Asian font triad (a:latin, a:ea, a:cs)
 * so PowerPoint and WPS never fall back to SimSun/DengXian for Chinese text.
 */
export function ensureCjkFontTriad(slideXml: string, defaultFont: string): string {
  const escapedDefault = xmlEscape(defaultFont);
  return slideXml.replace(/<a:rPr\b([^>]*)>([\s\S]*?)<\/a:rPr>|<a:rPr\b([^>]*)\/>/g, (full, attrs1, inner, attrs2) => {
    const attrs = attrs1 ?? attrs2 ?? '';
    let body = inner ?? '';
    const existingLatin = /<a:latin\b[^>]*typeface="([^"]+)"/.exec(body)?.[1];
    const typeface = existingLatin && !existingLatin.startsWith('+') ? existingLatin : escapedDefault;
    for (const tag of ['a:latin', 'a:ea', 'a:cs']) {
      const re = new RegExp(`<${tag}\\b[^>]*/>`);
      if (re.test(body)) {
        body = body.replace(re, `<${tag} typeface="${typeface}"/>`);
      } else {
        body += `<${tag} typeface="${typeface}"/>`;
      }
    }
    return `<a:rPr${attrs}>${body}</a:rPr>`;
  });
}

function normalizeGeneratedSlideXml(xml: string): string {
  // PptxGenJS assigns IDs independently for some graphic frames and emits
  // paragraph properties for each run. DrawingML expects slide-wide IDs
  // and a single properties element at the start of each paragraph.
  let nextId = 1;
  return xml.replace(/<p:cNvPr id="\d+"/g, () => `<p:cNvPr id="${nextId++}"`)
    .replace(/<a:p>[\s\S]*?<\/a:p>/g, paragraph => {
      let propertiesSeen = false;
      return paragraph.replace(/<a:pPr\b[^>]*\/>|<a:pPr\b[^>]*>[\s\S]*?<\/a:pPr>/g, properties => {
        if (propertiesSeen) return '';
        propertiesSeen = true;
        return properties;
      });
    });
}

function softShadowXml(alphaPct = 8): string {
  const alphaVal = Math.round(alphaPct * 1000);
  return `<a:effectLst><a:outerShdw blurRad="101600" dist="25400" dir="5400000" algn="tl" rotWithShape="0"><a:srgbClr val="0F172A"><a:alpha val="${alphaVal}"/></a:srgbClr></a:outerShdw></a:effectLst>`;
}

function applyShapePostProcessing(slideXml: string, meta: ShapeCraftMetadata): string {
  const roundMap = new Map(meta.roundRects.map(item => [item.objectName, item]));
  const shadowSet = new Set(meta.shadowObjectNames);
  const zeroMarginSet = new Set(meta.zeroMarginObjectNames);

  return slideXml.replace(/<p:sp\b[\s\S]*?<\/p:sp>/g, shapeXml => {
    const nameMatch = /<p:cNvPr\b[^>]*\bname="([^"]+)"/.exec(shapeXml);
    const name = nameMatch?.[1];
    if (!name) return shapeXml;
    let updated = shapeXml;

    const round = roundMap.get(name);
    if (round) {
      const adjVal = computeNormalizedRoundRectAdj(round.wIn, round.hIn, round.radiusIn);
      const avLst = `<a:avLst><a:gd name="adj" fmla="val ${adjVal}"/></a:avLst>`;
      updated = updated.replace(
        /<a:prstGeom\s+prst="roundRect"\s*\/>|<a:prstGeom\s+prst="roundRect">[\s\S]*?<\/a:prstGeom>/,
        `<a:prstGeom prst="roundRect">${avLst}</a:prstGeom>`,
      );
    }

    if (shadowSet.has(name)) {
      updated = updated.replace(/<a:effectLst\b[\s\S]*?<\/a:effectLst>|<a:effectLst\b[^>]*\/>/g, '');
      updated = updated.replace(/<\/p:spPr>/, `${softShadowXml(8)}</p:spPr>`);
    }

    if (zeroMarginSet.has(name)) {
      updated = updated.replace(/<a:bodyPr\b([^>]*?)(\/?)>/, (_, attrs: string, selfClose: string) => {
        let cleaned = attrs
          .replace(/\s+lIns="[^"]*"/g, '')
          .replace(/\s+rIns="[^"]*"/g, '')
          .replace(/\s+tIns="[^"]*"/g, '')
          .replace(/\s+bIns="[^"]*"/g, '');
        cleaned += ' lIns="0" rIns="0" tIns="0" bIns="0"';
        return `<a:bodyPr${cleaned}${selfClose}>`;
      });
    }

    return updated;
  });
}

/**
 * Applies executive-pptx-skill OOXML craft rules to a PPTX archive in place:
 * 1. Exact 12192000 x 6858000 EMU with type="screen16x9"
 * 2. Physical corner-radius normalization on roundRect shapes
 * 3. Subtle 8% native outerShdw on shadowed cards
 * 4. Zero text-frame margins on narrow decorative accent shapes
 * 5. Explicit a:latin / a:ea / a:cs CJK font triad
 */
export async function applyExecutiveOoxmlCraft(
  pptxPath: string,
  perSlideMeta: ShapeCraftMetadata[],
): Promise<void> {
  const archive = await readBoundedPptxArchiveFile(pptxPath);

  const presFile = archive.file('ppt/presentation.xml');
  if (presFile) {
    let presXml = await presFile.async('string');
    presXml = presXml.replace(
      /<p:sldSz\b[^>]*\/>/,
      `<p:sldSz cx="${EXACT_SLIDE_WIDTH_EMU}" cy="${EXACT_SLIDE_HEIGHT_EMU}" type="screen16x9"/>`,
    );
    archive.file('ppt/presentation.xml', presXml);
  }

  const slidePaths = Object.keys(archive.files)
    .filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => Number(a.match(/slide(\d+)/)?.[1] ?? 0) - Number(b.match(/slide(\d+)/)?.[1] ?? 0));

  for (let i = 0; i < slidePaths.length; i += 1) {
    const slidePath = slidePaths[i]!;
    const file = archive.file(slidePath);
    if (!file) continue;
    const meta = perSlideMeta[i] ?? {
      fontName: 'PingFang SC',
      roundRects: [],
      shadowObjectNames: [],
      zeroMarginObjectNames: [],
    };
    let xml = await file.async('string');
    xml = applyShapePostProcessing(normalizeGeneratedSlideXml(xml), meta);
    xml = ensureCjkFontTriad(xml, meta.fontName);
    archive.file(slidePath, xml);
  }

  await writeFile(pptxPath, await archive.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}
