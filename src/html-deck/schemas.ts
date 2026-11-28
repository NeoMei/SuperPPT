import { z } from 'zod';

const FontNameSchema = z.string().trim().min(1).max(100).regex(/^[^<>&"\x00-\x1f]+$/);

export const HexColorSchema = z.string().regex(/^#?[0-9a-fA-F]{6}$/);

export const HtmlPaletteIdSchema = z.enum(['cool', 'mid', 'warm']);
export type HtmlPaletteId = z.infer<typeof HtmlPaletteIdSchema>;

export const HtmlDeckThemeSchema = z.object({
  id: HtmlPaletteIdSchema,
  name: z.string(),
  fontName: FontNameSchema.default('PingFang SC'),
  navyDark: z.string(),
  navy: z.string(),
  navyMid: z.string(),
  accent: z.string(),
  accentDark: z.string(),
  accentLight: z.string(),
  accentBorder: z.string(),
  accentMint: z.string(),
  gold: z.string(),
  goldBright: z.string(),
  goldLight: z.string(),
  goldBorder: z.string(),
  rust: z.string(),
  rustLight: z.string(),
  bg: z.string(),
  surface: z.string(),
  border: z.string(),
  text: z.string(),
  textSub: z.string(),
  textMuted: z.string(),
}).strict();
export type HtmlDeckTheme = z.infer<typeof HtmlDeckThemeSchema>;

export const HTML_DECK_THEMES: Record<HtmlPaletteId, HtmlDeckTheme> = {
  cool: {
    id: 'cool',
    name: '偏冷',
    fontName: 'PingFang SC',
    navyDark: '#0C1E3E',
    navy: '#1E3A8A',
    navyMid: '#1D4ED8',
    accent: '#0284C7',
    accentDark: '#0369A1',
    accentLight: '#F0F9FF',
    accentBorder: '#BAE6FD',
    accentMint: '#38BDF8',
    gold: '#059669',
    goldBright: '#34D399',
    goldLight: '#ECFDF5',
    goldBorder: '#A7F3D0',
    rust: '#C2410C',
    rustLight: '#FFF7ED',
    bg: '#F8FAFC',
    surface: '#FFFFFF',
    border: '#E2E8F0',
    text: '#1E293B',
    textSub: '#475569',
    textMuted: '#64748B',
  },
  mid: {
    id: 'mid',
    name: '基准中线',
    fontName: 'PingFang SC',
    navyDark: '#0B1F3A',
    navy: '#0F294A',
    navyMid: '#163863',
    accent: '#0D9488',
    accentDark: '#0F766E',
    accentLight: '#F0FDFA',
    accentBorder: '#99F6E4',
    accentMint: '#2DD4BF',
    gold: '#C88A2E',
    goldBright: '#E6B15A',
    goldLight: '#FFFBEB',
    goldBorder: '#FDE68A',
    rust: '#C2410C',
    rustLight: '#FFF7ED',
    bg: '#F7F9FC',
    surface: '#FFFFFF',
    border: '#E2E8F0',
    text: '#1E293B',
    textSub: '#475569',
    textMuted: '#64748B',
  },
  warm: {
    id: 'warm',
    name: '偏暖',
    fontName: 'PingFang SC',
    navyDark: '#0F172A',
    navy: '#111827',
    navyMid: '#1F2937',
    accent: '#D97706',
    accentDark: '#B45309',
    accentLight: '#FFFBEB',
    accentBorder: '#FDE68A',
    accentMint: '#F59E0B',
    gold: '#2563EB',
    goldBright: '#60A5FA',
    goldLight: '#EFF6FF',
    goldBorder: '#BFDBFE',
    rust: '#C2410C',
    rustLight: '#FFF7ED',
    bg: '#F9FAFB',
    surface: '#FFFFFF',
    border: '#E5E7EB',
    text: '#1F2937',
    textSub: '#4B5563',
    textMuted: '#6B7280',
  },
};

export const TextRunSchema = z.object({
  text: z.string().max(20_000),
  fontSizePt: z.number().min(1).max(400),
  bold: z.boolean().default(false),
  italic: z.boolean().default(false),
  color: HexColorSchema.default('#1E293B'),
  fontName: FontNameSchema.optional(),
}).strict();
export type TextRun = z.infer<typeof TextRunSchema>;

export const TextParagraphSchema = z.object({
  runs: z.array(TextRunSchema).min(1),
  align: z.enum(['left', 'center', 'right', 'justify']).default('left'),
  lineSpacing: z.number().positive().default(1.25),
  spaceAfterPt: z.number().nonnegative().default(0),
}).strict();
export type TextParagraph = z.infer<typeof TextParagraphSchema>;

const BoxBase = {
  xIn: z.number(),
  yIn: z.number(),
  wIn: z.number().positive(),
  hIn: z.number().positive(),
};

export const RectElementSchema = z.object({
  kind: z.literal('rect'),
  ...BoxBase,
  fillColor: HexColorSchema.nullable().default(null),
  borderColor: HexColorSchema.nullable().default(null),
  borderPt: z.number().nonnegative().default(0),
  rounded: z.boolean().default(false),
  radiusIn: z.number().nonnegative().default(0),
  shadow: z.boolean().default(false),
}).strict();

export const TextElementSchema = z.object({
  kind: z.literal('text'),
  ...BoxBase,
  paragraphs: z.array(TextParagraphSchema).min(1),
  valign: z.enum(['top', 'middle', 'bottom']).default('top'),
  marginLIn: z.number().nonnegative().default(0.04),
  marginRIn: z.number().nonnegative().default(0.04),
  marginTIn: z.number().nonnegative().default(0.02),
  marginBIn: z.number().nonnegative().default(0.02),
  fillColor: HexColorSchema.nullable().default(null),
  borderColor: HexColorSchema.nullable().default(null),
  borderPt: z.number().nonnegative().default(0),
  rounded: z.boolean().default(false),
  radiusIn: z.number().nonnegative().default(0),
  shadow: z.boolean().default(false),
  wordWrap: z.boolean().default(true),
}).strict();

const paddingPt = z.number().nonnegative();
const cellBorder = z.object({ widthPt: z.number().positive(), color: HexColorSchema }).strict().nullable();

export const TableCellSchema = z.object({
  borders: z.tuple([cellBorder, cellBorder, cellBorder, cellBorder]).optional(),
  paddingPt: z.tuple([paddingPt, paddingPt, paddingPt, paddingPt]).optional(),
  paragraphs: z.array(TextParagraphSchema),
  fillColor: HexColorSchema.nullable().default('#FFFFFF'),
  borderColor: HexColorSchema.default('#E2E8F0'),
  valign: z.enum(['top', 'middle', 'bottom']).default('middle'),
  colSpan: z.number().int().positive().optional(),
  rowSpan: z.number().int().positive().optional(),
}).strict();

export const TableElementSchema = z.object({
  kind: z.literal('table'),
  ...BoxBase,
  colWidthsIn: z.array(z.number().positive()).min(1).max(30),
  rowHeightsIn: z.array(z.number().positive()).min(1).max(50),
  rows: z.array(z.array(TableCellSchema).min(1).max(30)).min(1).max(50),
}).strict();

export const DoughnutChartElementSchema = z.object({
  kind: z.literal('doughnut'),
  ...BoxBase,
  categories: z.array(z.string().min(1).max(500)).min(1).max(50),
  values: z.array(z.number().min(0).max(1e100)).min(1).max(50),
  colors: z.array(HexColorSchema).min(1).max(50),
  holeSizePct: z.number().int().min(10).max(90).default(62),
  centerBig: z.string().default(''),
  centerSub: z.string().default(''),
  centerBigColor: HexColorSchema.default('#0F294A'),
  centerSubColor: HexColorSchema.default('#475569'),
}).strict().refine(chart =>
  chart.categories.length === chart.values.length && chart.colors.length === chart.values.length
  && chart.values.some(value => value > 0),
  'Doughnut requires one category and color per value, and a positive total');

export const StackedBarElementSchema = z.object({
  kind: z.literal('stacked-bar'),
  ...BoxBase,
  segments: z.array(z.object({
    ratio: z.number().positive().max(1e100),
    label: z.string(),
    color: HexColorSchema,
    textColor: HexColorSchema.default('#FFFFFF'),
  }).strict()).min(1).max(30),
  gapIn: z.number().nonnegative().default(0.06),
  fontSizePt: z.number().positive().default(13.5),
  radiusIn: z.number().nonnegative().default(0.07),
}).strict().refine(bar => bar.gapIn * (bar.segments.length - 1) < bar.wIn,
  'Stacked bar gaps must fit inside its width');

export const BarChartElementSchema = z.object({
  kind: z.literal('bar-chart'),
  ...BoxBase,
  orientation: z.enum(['horizontal', 'vertical']).default('horizontal'),
  items: z.array(z.object({
    label: z.string(),
    value: z.number().min(0).max(1e100),
    displayValue: z.string().optional(),
    color: HexColorSchema.default('#0D9488'),
  }).strict()).min(1).max(50),
  maxValue: z.number().positive().max(1e100).optional(),
  labelColor: HexColorSchema.default('#1E293B'),
  valueColor: HexColorSchema.default('#0F294A'),
}).strict().refine(bar => bar.maxValue === undefined || bar.items.every(item => item.value <= bar.maxValue!),
  'Bar chart values must fit the configured scale');

export const ArrowElementSchema = z.object({
  kind: z.literal('arrow'),
  ...BoxBase,
  direction: z.enum(['right', 'up', 'down', 'left']).default('right'),
  fillColor: HexColorSchema.default('#0D9488'),
}).strict();

export const IconElementSchema = z.object({
  kind: z.literal('icon'),
  xIn: z.number(),
  yIn: z.number(),
  sizeIn: z.number().positive(),
  iconName: z.string().min(1),
  bgColor: HexColorSchema.optional(),
  strokeColor: HexColorSchema.optional(),
}).strict();

export const CoverBgElementSchema = z.object({
  kind: z.literal('cover-bg'),
  paletteId: HtmlPaletteIdSchema.default('mid'),
}).strict();

export const HtmlSlideElementSchema = z.discriminatedUnion('kind', [
  RectElementSchema,
  TextElementSchema,
  TableElementSchema,
  DoughnutChartElementSchema,
  StackedBarElementSchema,
  BarChartElementSchema,
  ArrowElementSchema,
  IconElementSchema,
  CoverBgElementSchema,
]);
export type HtmlSlideElement = z.infer<typeof HtmlSlideElementSchema>;

export const HtmlSlideLayoutSchema = z.object({
  id: z.string().min(1).default('slide-1'),
  backgroundColor: HexColorSchema.default('#F7F9FC'),
  fontName: FontNameSchema.default('PingFang SC'),
  elements: z.array(HtmlSlideElementSchema).min(1).max(500),
}).strict();
export type HtmlSlideLayout = z.infer<typeof HtmlSlideLayoutSchema>;

export const PptxVerificationReportSchema = z.object({
  slideCount: z.number().int().nonnegative(),
  slideWidthEmu: z.number().int().nonnegative(),
  slideHeightEmu: z.number().int().nonnegative(),
  slideSizeType: z.string().nullable(),
  errors: z.array(z.string()),
  warnings: z.array(z.string()),
  slidesHtml: z.array(z.string()).default([]),
}).strict();
export type PptxVerificationReport = z.infer<typeof PptxVerificationReportSchema>;
