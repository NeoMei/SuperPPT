import JSZip from "jszip";
import { posix } from "node:path";
import { Readable } from "node:stream";

import { readRegularFileNoFollow, type SafeReadOperations } from "../project/safe-file.js";
import { scanOoxmlRanges, type OoxmlElementRange } from "./ooxml.js";

export const MAX_PPTX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_PPTX_ARCHIVE_ENTRIES = 4096;
const MAX_PPTX_ARCHIVE_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_PPTX_ARCHIVE_TOTAL_BYTES = 512 * 1024 * 1024;
const MIN_RATIO_CHECK_BYTES = 8 * 1024 * 1024;
const MAX_PPTX_ARCHIVE_EXPANSION_RATIO = 500;
const MAX_CHART_WORKBOOK_BYTES = 8 * 1024 * 1024;
const MAX_CHART_WORKBOOK_PART_BYTES = 4 * 1024 * 1024;
const C = "http://schemas.openxmlformats.org/drawingml/2006/chart";
const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const S = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const CT = "http://schemas.openxmlformats.org/package/2006/content-types";
const XLSX_TYPE_PREFIX = "application/vnd.openxmlformats-officedocument.spreadsheetml.";
const WORKSHEET_NAME = "Sheet1";
export const CHART_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.drawingml.chart+xml";
export const WORKBOOK_CONTENT_TYPE = XLSX_TYPE_PREFIX + "sheet";
const WORKBOOK_PART_PATH = /^ppt\/embeddings\/[A-Za-z0-9_-]+\.xlsx$/;
const CHART_PART_PATH = /^ppt\/charts\/[A-Za-z0-9_-]+\.xml$/;

type LoadedZipEntry = {
  _data?: {
    compressedSize?: unknown;
    uncompressedSize?: unknown;
  };
};

function archiveEntrySizes(entry: JSZip.JSZipObject, name: string): {
  compressedSize: number;
  uncompressedSize: number;
} {
  const data = (entry as unknown as LoadedZipEntry)._data;
  const compressedSize = data?.compressedSize;
  const uncompressedSize = data?.uncompressedSize;
  if (
    !Number.isSafeInteger(compressedSize)
    || !Number.isSafeInteger(uncompressedSize)
    || (compressedSize as number) < 0
    || (uncompressedSize as number) < 0
  ) throw new Error(`PPTX archive entry has unavailable expansion metadata: ${name}`);
  return { compressedSize: compressedSize as number, uncompressedSize: uncompressedSize as number };
}

function assertArchiveExpansionBudget(zip: JSZip): number {
  const entries = Object.entries(zip.files).filter(([, entry]) => !entry.dir);
  if (entries.length > MAX_PPTX_ARCHIVE_ENTRIES) {
    throw new Error(`PPTX archive entry budget exceeded (${entries.length} > ${MAX_PPTX_ARCHIVE_ENTRIES})`);
  }
  let totalUncompressed = 0;
  for (const [name, entry] of entries) {
    if (
      /(?:^|\/)vbaProject(?:Signature)?\.bin$/i.test(name)
      || /^ppt\/(?:activeX|externalLinks)\//i.test(name)
      || (/^ppt\/embeddings\//i.test(name) && !WORKBOOK_PART_PATH.test(name))
      || /^customUI\//i.test(name)
      || /^ppt\/connections\.xml$/i.test(name)
    ) throw new Error(`PPTX archive contains unsupported active content: ${name}`);
    const { compressedSize, uncompressedSize } = archiveEntrySizes(entry, name);
    if (uncompressedSize > MAX_PPTX_ARCHIVE_ENTRY_BYTES) {
      throw new Error(`PPTX archive entry expansion budget exceeded: ${name}`);
    }
    totalUncompressed += uncompressedSize;
    if (!Number.isSafeInteger(totalUncompressed) || totalUncompressed > MAX_PPTX_ARCHIVE_TOTAL_BYTES) {
      throw new Error("PPTX archive total expansion budget exceeded");
    }
    if (
      uncompressedSize >= MIN_RATIO_CHECK_BYTES
      && (compressedSize === 0 || uncompressedSize / compressedSize > MAX_PPTX_ARCHIVE_EXPANSION_RATIO)
    ) throw new Error(`PPTX archive expansion ratio budget exceeded: ${name}`);
  }
  return totalUncompressed;
}

function attribute(element: OoxmlElementRange, name: string, namespace = ""): string | undefined {
  return element.attributes.find((item) => item.namespaceUri === namespace && item.localName === name)?.value;
}

function requireRoot(xml: string, namespaceUri: string, localName: string) {
  if (/<!DOCTYPE\b/i.test(xml)) throw new Error("OOXML document types are unsupported");
  const [root, ...children] = scanOoxmlRanges(xml).elements;
  if (root?.namespaceUri !== namespaceUri || root.localName !== localName) {
    throw new Error(`Expected OOXML ${localName} document`);
  }
  return { root, children };
}

function packageRelationships(xml: string, strict = true) {
  const { root, children } = requireRoot(xml, REL, "Relationships");
  const ids = new Set<string>();
  return children.flatMap((element) => {
    if (!strict && (element.namespaceUri !== REL || element.localName !== "Relationship")) return [];
    const id = attribute(element, "Id");
    const target = attribute(element, "Target");
    const type = attribute(element, "Type");
    if (element.namespaceUri !== REL || element.localName !== "Relationship" || element.parentStart !== root.start
      || !id || !target || !type || ids.has(id)) throw new Error("Invalid OOXML package relationship");
    ids.add(id);
    return [{ id, target, type, mode: attribute(element, "TargetMode") }];
  });
}

function packageContentTypes(xml: string) {
  const { root, children } = requireRoot(xml, CT, "Types");
  const overrides = new Map<string, string>(), defaults = new Map<string, string>();
  for (const element of children) {
    if (element.namespaceUri !== CT || element.parentStart !== root.start) throw new Error("Invalid OOXML content type");
    const isDefault = element.localName === "Default";
    const key = attribute(element, isDefault ? "Extension" : "PartName");
    const type = attribute(element, "ContentType");
    const table = isDefault ? defaults : overrides;
    const normalizedKey = key && (isDefault ? key.toLowerCase() : key);
    if ((!isDefault && element.localName !== "Override") || !normalizedKey || !type || table.has(normalizedKey)) {
      throw new Error("Invalid OOXML content type");
    }
    table.set(normalizedKey, type);
  }
  return {
    overrides, defaults,
    typeFor: (part: string) => overrides.get(`/${part}`)
      ?? defaults.get(part === "_rels/.rels" ? "rels" : posix.extname(part).slice(1).toLowerCase()),
  };
}

export function nativeChartTarget(target: string): string {
  const part = target.startsWith("/ppt/charts/") ? target.slice(1)
    : target.startsWith("../charts/") ? `ppt/${target.slice(3)}` : "";
  if (!CHART_PART_PATH.test(part)) throw new Error("Invalid donor chart path");
  return part;
}

export async function readNativeChartParts(zip: JSZip, chartPart: string) {
  if (!CHART_PART_PATH.test(chartPart)) throw new Error("Invalid chart part path");
  const xml = await zip.file(chartPart)?.async("string");
  const relsXml = await zip.file(`ppt/charts/_rels/${posix.basename(chartPart)}.rels`)?.async("string");
  if (!xml || !relsXml) throw new Error("Chart must have an embedded workbook relationship");
  const { root, children } = requireRoot(xml, C, "chartSpace");
  const data = children.filter((element) => element.namespaceUri === C && element.localName === "externalData");
  const dataId = data.length === 1 ? attribute(data[0], "id", R) : undefined;
  const [rel, ...otherRels] = packageRelationships(relsXml);
  if (!dataId || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(dataId) || data[0].parentStart !== root.start
    || !rel || otherRels.length || rel.id !== dataId || rel.type !== `${R}/package`
    || (rel.mode !== undefined && rel.mode !== "Internal")) throw new Error("Unsupported chart data relationship");
  for (const element of [root, ...children]) {
    if (element.attributes.some((item) => item.namespaceUri === R && (element !== data[0] || item.localName !== "id"))) {
      throw new Error("Unsupported chart relationship reference");
    }
    if (element.namespaceUri === C && element.localName === "f"
      && !/^Sheet1!\$[A-Z]{1,3}\$\d+(?::\$[A-Z]{1,3}\$\d+)?$/.test(xml.slice(element.openEnd, element.closeStart))) {
      throw new Error("Chart data references must be local worksheet ranges");
    }
  }
  const workbookPart = rel.target.startsWith("/ppt/embeddings/") ? rel.target.slice(1)
    : rel.target.startsWith("../embeddings/") ? `ppt/${rel.target.slice(3)}` : "";
  if (!WORKBOOK_PART_PATH.test(workbookPart) || !zip.file(workbookPart)) throw new Error("Invalid chart workbook path");
  return { xml, workbookPart, relationshipId: dataId };
}

const DOC_PROPS = "http://schemas.openxmlformats.org/officeDocument/2006/extended-properties";
const CORE_PROPS = "http://schemas.openxmlformats.org/package/2006/metadata/core-properties";
const OFFICE_TYPE_PREFIX = "application/vnd.openxmlformats-officedocument.";
// The package surface used by PptxGenJS chart data. Workbook and worksheet
// markup is limited to a single data sheet, literal cells, and formatting.
const workbookXmlParts = new Map([
  ["xl/workbook.xml", { namespace: S, root: "workbook", type: XLSX_TYPE_PREFIX + "sheet.main+xml",
    elements: "fileVersion workbookPr bookViews workbookView sheets sheet calcPr" }],
  ["xl/worksheets/sheet1.xml", { namespace: S, root: "worksheet", type: XLSX_TYPE_PREFIX + "worksheet+xml",
    elements: "dimension sheetViews sheetView selection sheetFormatPr cols col sheetData row c v is t pageMargins tableParts tablePart" }],
  ["xl/sharedStrings.xml", { namespace: S, root: "sst", type: XLSX_TYPE_PREFIX + "sharedStrings+xml", elements: "si t" }],
  ["xl/tables/table1.xml", { namespace: S, root: "table", type: XLSX_TYPE_PREFIX + "table+xml", elements: "tableColumns tableColumn tableStyleInfo" }],
  ["xl/styles.xml", { namespace: S, root: "styleSheet", type: XLSX_TYPE_PREFIX + "styles+xml" }],
  ["xl/theme/theme1.xml", { namespace: A, root: "theme", type: OFFICE_TYPE_PREFIX + "theme+xml" }],
  ["docProps/core.xml", { namespace: CORE_PROPS, root: "coreProperties",
    type: "application/vnd.openxmlformats-package.core-properties+xml" }],
  ["docProps/app.xml", { namespace: DOC_PROPS, root: "Properties", type: OFFICE_TYPE_PREFIX + "extended-properties+xml" }],
]);
const workbookRelationshipFiles = new Map([
  ["_rels/.rels", new Map([
    ["xl/workbook.xml", `${R}/officeDocument`],
    ["docProps/core.xml", `${REL}/metadata/core-properties`],
    ["docProps/app.xml", `${R}/extended-properties`],
  ])],
  ["xl/_rels/workbook.xml.rels", new Map([
    ["worksheets/sheet1.xml", `${R}/worksheet`],
    ["sharedStrings.xml", `${R}/sharedStrings`],
    ["styles.xml", `${R}/styles`],
    ["theme/theme1.xml", `${R}/theme`],
  ])],
  ["xl/worksheets/_rels/sheet1.xml.rels", new Map([["../tables/table1.xml", `${R}/table`]])],
]);

async function readBoundedEntry(entry: JSZip.JSZipObject, maximum: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of new Readable().wrap(entry.nodeStream()) as Readable & AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > maximum) throw new Error("Chart workbook expansion budget exceeded");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

// JSZip exposes a map keyed by filename. Check the ZIP32 records first so a
// generated workbook has one unambiguous name and payload for each member.
function assertWorkbookZipLayout(bytes: Buffer, maximumRecords: number): number {
  const end = bytes.length - 22;
  if (end < 0 || bytes.readUInt32LE(end) !== 0x06054b50 || bytes.readUInt32LE(end + 4) !== 0
    || bytes.readUInt16LE(end + 20) !== 0) throw new Error("Expected a single-disk chart workbook ZIP");
  const count = bytes.readUInt16LE(end + 10);
  const centralStart = bytes.readUInt32LE(end + 16);
  if (count !== bytes.readUInt16LE(end + 8) || count > maximumRecords
    || centralStart + bytes.readUInt32LE(end + 12) !== end) throw new Error("Invalid chart workbook ZIP directory");
  let central = centralStart;
  let local = 0;
  const names = new Set<string>();
  for (let i = 0; i < count; i++) {
    if (central + 46 > end || local + 30 > centralStart || bytes.readUInt32LE(central) !== 0x02014b50
      || bytes.readUInt32LE(local) !== 0x04034b50 || bytes.readUInt32LE(central + 42) !== local
      || bytes.readUInt16LE(central + 8) !== 0 || bytes.readUInt16LE(local + 6) !== 0
      || !bytes.subarray(central + 10, central + 28).equals(bytes.subarray(local + 8, local + 26))) {
      throw new Error("Inconsistent chart workbook ZIP entry headers");
    }
    const nameLength = bytes.readUInt16LE(central + 28);
    const centralNameEnd = central + 46 + nameLength;
    const localNameEnd = local + 30 + nameLength;
    if (!nameLength || centralNameEnd > end || localNameEnd > centralStart
      || bytes.readUInt16LE(local + 26) !== nameLength || bytes.readUInt16LE(local + 28) !== 0
      || bytes.readUInt32LE(central + 30) !== 0 || bytes.readUInt16LE(central + 34) !== 0
      || !bytes.subarray(central + 46, centralNameEnd).equals(bytes.subarray(local + 30, localNameEnd))) {
      throw new Error("Inconsistent chart workbook ZIP filenames");
    }
    const name = bytes.toString("latin1", central + 46, centralNameEnd);
    if (names.has(name.toLowerCase())) throw new Error("Duplicate chart workbook ZIP entry");
    names.add(name.toLowerCase());
    local = localNameEnd + bytes.readUInt32LE(central + 20);
    central = centralNameEnd;
  }
  if (local !== centralStart || central !== end) throw new Error("Unexpected chart workbook ZIP data");
  return count;
}

async function readWorkbookXml(entry: JSZip.JSZipObject): Promise<string> {
  const xml = new TextDecoder("utf-8", { fatal: true }).decode(await readBoundedEntry(entry, MAX_CHART_WORKBOOK_PART_BYTES));
  const encoding = /^<\?xml[^>]*\bencoding\s*=\s*(["'])([^"']+)\1/i.exec(xml)?.[2];
  if (encoding && encoding.toLowerCase() !== "utf-8") throw new Error("Unsupported chart workbook XML encoding");
  return xml;
}

async function validateChartWorkbook(bytes: Buffer): Promise<number> {
  const maximumParts = 1 + workbookXmlParts.size + workbookRelationshipFiles.size;
  const count = assertWorkbookZipLayout(bytes, maximumParts + 10);
  const zip = await JSZip.loadAsync(bytes);
  const allEntries = Object.values(zip.files);
  if (allEntries.length !== count) throw new Error("Ambiguous chart workbook ZIP entries");
  const entries = allEntries.filter((entry) => !entry.dir);
  if (entries.length > maximumParts) throw new Error("Chart workbook entry budget exceeded");
  let total = 0;
  for (const entry of entries) {
    if (entry.unsafeOriginalName !== entry.name ||
      (entry.name !== "[Content_Types].xml" && !workbookXmlParts.has(entry.name) && !workbookRelationshipFiles.has(entry.name))) {
      throw new Error(`Unsupported chart workbook part: ${entry.name}`);
    }
    const { uncompressedSize } = archiveEntrySizes(entry, entry.name);
    total += uncompressedSize;
    if (uncompressedSize > MAX_CHART_WORKBOOK_PART_BYTES || total > MAX_CHART_WORKBOOK_BYTES) {
      throw new Error("Chart workbook expansion budget exceeded");
    }
  }
  const xml = async (name: string) => {
    const entry = zip.file(name);
    if (!entry) throw new Error(`Missing chart workbook part: ${name}`);
    return readWorkbookXml(entry);
  };
  const types = packageContentTypes(await xml("[Content_Types].xml"));
  const allowedDefaults = new Map([
    ["xml", "application/xml"],
    ["rels", "application/vnd.openxmlformats-package.relationships+xml"],
  ]);
  for (const [extension, type] of types.defaults) {
    if (allowedDefaults.get(extension) !== type) throw new Error("Unsupported chart workbook content type default");
  }
  for (const [part, type] of types.overrides) {
    if (!part.startsWith("/") || workbookXmlParts.get(part.slice(1))?.type !== type || !zip.file(part.slice(1))) {
      throw new Error("Unsupported chart workbook content type override");
    }
  }
  const relsByFile = new Map<string, ReturnType<typeof packageRelationships>>();
  for (const [name, allowed] of workbookRelationshipFiles) {
    if (!zip.file(name)) continue;
    if (types.typeFor(name) !== allowedDefaults.get("rels")) throw new Error("Invalid chart workbook relationship content type");
    const relationships = packageRelationships(await xml(name));
    const sourceDirectory = posix.dirname(posix.dirname(name));
    for (const rel of relationships) {
      if (allowed.get(rel.target) !== rel.type || (rel.mode !== undefined && rel.mode !== "Internal")
        || !zip.file(posix.join(sourceDirectory, rel.target))) throw new Error("Unsupported chart workbook relationship");
    }
    relsByFile.set(name, relationships);
  }
  if (!relsByFile.get("_rels/.rels")?.some((rel) => rel.type === `${R}/officeDocument`)
    || !zip.file("xl/worksheets/sheet1.xml")) throw new Error("Chart data must be an ordinary single-sheet workbook");
  for (const [name, spec] of workbookXmlParts) {
    if (!zip.file(name)) continue;
    if (types.typeFor(name) !== spec.type) throw new Error("Invalid chart workbook content type");
    const { root, children } = requireRoot(await xml(name), spec.namespace, spec.root);
    const allowed = spec.elements?.split(" ");
    for (const element of children) {
      if ((allowed && (element.namespaceUri !== spec.namespace || !allowed.includes(element.localName)))
        || /^(?:f|.*formula.*|definedName|AlternateContent|oleObjects|externalReferences)$/i.test(element.localName)) {
        throw new Error(`Unsupported chart workbook element: ${element.qualifiedName}`);
      }
    }
    const references = [root, ...children].flatMap((element) => element.attributes
      .filter((item) => item.namespaceUri === R).map((item) => ({ element, item })));
    for (const { element, item } of references) {
      const supported = name === "xl/workbook.xml" && element.localName === "sheet"
        ? ["xl/_rels/workbook.xml.rels", `${R}/worksheet`]
        : name === "xl/worksheets/sheet1.xml" && element.localName === "tablePart"
          ? ["xl/worksheets/_rels/sheet1.xml.rels", `${R}/table`] : undefined;
      if (!supported || item.localName !== "id"
        || !relsByFile.get(supported[0])?.some((rel) => rel.id === item.value && rel.type === supported[1])) {
        throw new Error("Unsupported chart workbook relationship reference");
      }
    }
    if (name === "xl/workbook.xml") {
      const sheets = children.filter((element) => element.localName === "sheet");
      if (references.length !== 1 || sheets.length !== 1 || attribute(sheets[0], "name") !== WORKSHEET_NAME) {
        throw new Error("Chart data must reference one local worksheet");
      }
    }
  }
  return total;
}

async function validatePptxEmbeddings(zip: JSZip, total: number): Promise<void> {
  const workbooks = new Set(Object.keys(zip.files).filter((name) => WORKBOOK_PART_PATH.test(name) && zip.file(name)));
  if (workbooks.size === 0) return;
  try {
    const types = packageContentTypes(await zip.file("[Content_Types].xml")!.async("string"));
    const chartTargets = new Set<string>();
    const workbookOwners = new Map<string, Set<string>>();
    for (const entry of Object.values(zip.files)) {
      const source = /^(?:(.*)\/)?_rels\/(.*)\.rels$/.exec(entry.name);
      if (entry.dir || !source) continue;
      const sourceDirectory = source[1] ?? "";
      const sourcePart = posix.join(sourceDirectory, source[2]);
      const rels = packageRelationships(await entry.async("string"), false);
      for (const rel of rels) {
        if (rel.type === `${R}/chart` && /^ppt\/slides\/slide\d+\.xml$/.test(sourcePart)
          && zip.file(sourcePart) && (rel.mode === undefined || rel.mode === "Internal")) {
          try { chartTargets.add(nativeChartTarget(rel.target)); } catch { /* Other chart target forms grant no embedding access. */ }
        }
        const part = internalRelationshipPart(sourceDirectory, rel.target);
        if (!part || !workbooks.has(part)) continue;
        if (!CHART_PART_PATH.test(sourcePart) || rel.type !== `${R}/package`) {
          throw new Error("Embedded workbook may only be linked by a native chart");
        }
        const owners = workbookOwners.get(part) ?? new Set<string>();
        owners.add(sourcePart);
        workbookOwners.set(part, owners);
      }
    }
    for (const workbook of workbooks) {
      const owners = workbookOwners.get(workbook);
      if (!owners?.size || types.typeFor(workbook) !== WORKBOOK_CONTENT_TYPE) {
        throw new Error("Embedded workbook must be linked by a native chart and declare an XLSX content type");
      }
      for (const chartPart of owners) {
        if (!chartTargets.has(chartPart) || types.typeFor(chartPart) !== CHART_CONTENT_TYPE
          || (await readNativeChartParts(zip, chartPart)).workbookPart !== workbook) {
          throw new Error("Invalid chart workbook relationship chain");
        }
      }
      const entry = zip.file(workbook)!;
      if (archiveEntrySizes(entry, workbook).uncompressedSize > MAX_CHART_WORKBOOK_BYTES) {
        throw new Error("Chart workbook compressed size budget exceeded");
      }
      total += await validateChartWorkbook(await readBoundedEntry(entry, MAX_CHART_WORKBOOK_BYTES));
      if (total > MAX_PPTX_ARCHIVE_TOTAL_BYTES) throw new Error("PPTX archive total expansion budget exceeded");
    }
  } catch (error: unknown) {
    throw new Error(`PPTX archive contains unsupported active content: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function internalRelationshipPart(sourceDirectory: string, target: string): string | undefined {
  try {
    const source = sourceDirectory ? `${sourceDirectory}/` : "";
    const base = `https://internal.invalid/${source}`;
    const url = new URL(decodeURIComponent(target).replaceAll("\\", "/"), base);
    if (url.origin === "https://internal.invalid") return url.pathname.slice(1);
  } catch {
    // Unrelated targets are handled by their owning part.
  }
  return undefined;
}

export async function loadBoundedPptxArchive(bytes: Buffer): Promise<JSZip> {
  if (bytes.length <= 0 || bytes.length > MAX_PPTX_ARCHIVE_BYTES) {
    throw new Error("PPTX archive compressed size budget exceeded");
  }
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch (error: unknown) {
    throw new Error("PPTX archive is invalid", { cause: error });
  }
  await validatePptxEmbeddings(zip, assertArchiveExpansionBudget(zip));
  return zip;
}

export async function readBoundedPptxArchiveFile(
  path: string,
  operations: SafeReadOperations = {},
): Promise<JSZip> {
  return loadBoundedPptxArchive(await readBoundedPptxFile(path, operations));
}

export async function readBoundedPptxFile(
  path: string,
  operations: SafeReadOperations = {},
): Promise<Buffer> {
  const maximum = Math.min(operations.maxBytes ?? MAX_PPTX_ARCHIVE_BYTES, MAX_PPTX_ARCHIVE_BYTES);
  return readRegularFileNoFollow(path, { ...operations, maxBytes: maximum });
}
