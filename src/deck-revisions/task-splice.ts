import { randomUUID } from 'node:crypto';
import { basename, posix } from 'node:path';
import {
  CHART_CONTENT_TYPE, WORKBOOK_CONTENT_TYPE, loadBoundedPptxArchive, nativeChartTarget,
  readBoundedPptxArchiveFile, readNativeChartParts,
} from './archive.js';
import { extractElementRange, scanOoxmlRanges } from './ooxml.js';
import { transplantSlideContent, rewriteInternalSlideRelationships } from './shape-tree.js';
import { atomicWrite } from '../project/task-store.js';

const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

export type SpliceTaskSlideOptions = { professionalHtml?: boolean };

export async function spliceTaskSlide(
  candidate: string,
  targetPart: string,
  donorPath: string,
  options: SpliceTaskSlideOptions = {},
): Promise<void> {
  if (options.professionalHtml === true && !/^ppt\/slides\/slide\d+\.xml$/.test(targetPart)) {
    throw new Error('Invalid target slide part');
  }
  const target = await readBoundedPptxArchiveFile(candidate), donor = await readBoundedPptxArchiveFile(donorPath);
  const size = async (zip: typeof target) => {
    const element = scanOoxmlRanges(await zip.file('ppt/presentation.xml')!.async('string')).elements.find(e => e.namespaceUri === P && e.localName === 'sldSz');
    return ['cx', 'cy'].map(name => Number(element?.attributes.find(a => a.localName === name)?.value));
  };
  const [width, height] = await size(target), [donorWidth, donorHeight] = await size(donor);
  // The independent converter rounds 13 1/3 inches to 13.333. Permit <=0.001 inch
  // of rounding per axis, not resizing; retain all target geometry and donor shapes.
  if (![width, height, donorWidth, donorHeight].every(n => Number.isSafeInteger(n) && n > 0)
    || Math.abs(width - donorWidth) > 914 || Math.abs(height - donorHeight) > 914
    || Math.abs((width / height) / (donorWidth / donorHeight) - 1) > 0.0001) {
    throw new Error('Donor slide dimensions differ from the complete deck');
  }
  const slides = Object.keys(donor.files).filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n));
  if (slides.length !== 1) throw new Error('Expected one donor slide');
  const donorPart = slides[0], donorXml = await donor.file(donorPart)!.async('string');
  const xml = await target.file(targetPart)?.async('string');
  if (!xml) throw new Error('Target slide missing');
  const relPath = `ppt/slides/_rels/${basename(targetPart)}.rels`;
  const relationships = await target.file(relPath)?.async('string') ?? `<Relationships xmlns="${REL}"/>`;
  const donorRels = await donor.file(`ppt/slides/_rels/${basename(donorPart)}.rels`)?.async('string') ?? `<Relationships xmlns="${REL}"/>`;
  const used = new Set(scanOoxmlRanges(relationships).elements.flatMap(e => e.attributes.filter(a => a.localName === 'Id').map(a => a.value)));
  const imageIds = new Map<string, string>();
  const chartIds = options.professionalHtml === true ? new Map<string, string>() : undefined;
  const additions: Array<{ id: string; target: string; type: 'image' | 'chart' }> = [];
  const contentTypes: string[] = [];
  const allocateId = () => {
    let n = 1;
    while (used.has(`rId${n}`)) n++;
    const id = `rId${n}`;
    used.add(id);
    return id;
  };
  for (const rel of scanOoxmlRanges(donorRels).elements.filter(e => e.namespaceUri === REL && e.localName === 'Relationship')) {
    const attr = (n: string) => rel.attributes.find(a => a.namespaceUri === '' && a.localName === n)?.value;
    if (chartIds && attr('Type') === `${R}/chart`) {
      const mode = attr('TargetMode');
      if (mode !== undefined && mode !== 'Internal') throw new Error('External donor charts unsupported');
      const donorId = attr('Id');
      if (!donorId || chartIds.has(donorId) || imageIds.has(donorId)) throw new Error('Invalid donor chart relationship ID');
      const chart = await readNativeChartParts(donor, nativeChartTarget(attr('Target') ?? ''));
      const id = allocateId();
      const name = `superppt-${randomUUID()}`;
      const workbook = `${name}.xlsx`, chartFile = `${name}.xml`;
      const workbookTarget = `../embeddings/${workbook}`;
      target.file(`ppt/embeddings/${workbook}`, await donor.file(chart.workbookPart)!.async('nodebuffer'));
      target.file(`ppt/charts/${chartFile}`, chart.xml);
      target.file(`ppt/charts/_rels/${chartFile}.rels`,
        `<Relationships xmlns="${REL}"><Relationship Id="${chart.relationshipId}" Type="${R}/package" Target="${workbookTarget}"/></Relationships>`);
      chartIds.set(donorId, id);
      additions.push({ id, target: `../charts/${chartFile}`, type: 'chart' });
      contentTypes.push(
        `<Override xmlns="${CT}" PartName="/ppt/charts/${chartFile}" ContentType="${CHART_CONTENT_TYPE}"/>`,
        `<Override xmlns="${CT}" PartName="/ppt/embeddings/${workbook}" ContentType="${WORKBOOK_CONTENT_TYPE}"/>`,
      );
      continue;
    }
    if (attr('Type') !== `${R}/image`) continue;
    const mode = attr('TargetMode');
    if (mode === 'External' || (chartIds && mode !== undefined && mode !== 'Internal')) {
      throw new Error('External donor media unsupported');
    }
    const name = posix.normalize(posix.join('ppt/slides', attr('Target')!));
    if (!name.startsWith('ppt/media/')) throw new Error('Invalid donor media path');
    const image = await donor.file(name)?.async('nodebuffer');
    if (!image) throw new Error('Donor image missing');
    const donorId = attr('Id')!;
    if (chartIds?.has(donorId)) throw new Error('Invalid donor image relationship ID');
    const id = allocateId(), media = `superppt-${randomUUID()}.${name.split('.').at(-1)}`;
    imageIds.set(donorId, id);
    target.file(`ppt/media/${media}`, image);
    additions.push({ id, target: `../media/${media}`, type: 'image' });
  }
  target.file(targetPart, transplantSlideContent(xml, donorXml, imageIds, chartIds));
  target.file(relPath, rewriteInternalSlideRelationships(relationships, additions));
  // Add donor image content-type defaults without changing notes, slide IDs or other slides.
  const ct = await target.file('[Content_Types].xml')!.async('string');
  const donorCt = await donor.file('[Content_Types].xml')!.async('string');
  const extensions = new Set([...ct.matchAll(/Extension="([^"]+)"/g)].map(m => m[1]));
  const extra = [...donorCt.matchAll(/<Default\b[^>]*\/>/g)].map(m => m[0]).filter(s => {
    const extension = /Extension="([^"]+)"/.exec(s)?.[1];
    return extension && /ContentType="image\//.test(s) && !extensions.has(extension);
  }).join('');
  if (contentTypes.length) {
    const root = extractElementRange(ct, CT, 'Types');
    if (root.selfClosing) throw new Error('Expected PPTX content type declarations');
    target.file('[Content_Types].xml', ct.slice(0, root.closeStart) + extra + contentTypes.join('') + ct.slice(root.closeStart));
  } else target.file('[Content_Types].xml', ct.replace('</Types>', extra + '</Types>'));
  const output = await target.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  if (chartIds) await loadBoundedPptxArchive(output);
  await atomicWrite(candidate, output);
}
