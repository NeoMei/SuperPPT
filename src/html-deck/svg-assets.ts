import sharp from 'sharp';
import { HexColorSchema, HTML_DECK_THEMES, HtmlPaletteIdSchema, type HtmlPaletteId } from './schemas.js';

export type CircleIconSpec = {
  bg: string;
  stroke: string;
  paths: string;
};

/**
 * Pure-geometric minimalist circular vector icons ported from executive-pptx-skill.
 * Rendered to 140x140 RGBA PNG and always embedded at strict 1:1 square aspect ratio.
 */
export const ICON_SPECS: Record<string, CircleIconSpec> = {
  alert: {
    bg: '#FFF7ED',
    stroke: '#C2410C',
    paths: '<path d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>',
  },
  wrench: {
    bg: '#FFF7ED',
    stroke: '#C2410C',
    paths: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  },
  flow: {
    bg: '#EFF6FF',
    stroke: '#0F294A',
    paths: '<rect x="3" y="3" width="6" height="6" rx="1.5"/><rect x="15" y="15" width="6" height="6" rx="1.5"/><path d="M9 6h4a2 2 0 0 1 2 2v7m0 0-2.5-2.5M15 15l2.5-2.5"/>',
  },
  sparkles: {
    bg: '#F0FDFA',
    stroke: '#0D9488',
    paths: '<path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9L12 3z"/><path d="M5 17l.9 2.1L8 20l-2.1.9L5 23l-.9-2.1L2 20l2.1-.9L5 17z"/>',
  },
  scan: {
    bg: '#F0FDFA',
    stroke: '#0D9488',
    paths: '<path d="M4 7V5a2 2 0 0 1 2-2h2M16 3h2a2 2 0 0 1 2 2v2M20 17v2a2 2 0 0 1-2 2h-2M8 21H6a2 2 0 0 1-2-2v-2"/><rect x="7" y="7" width="10" height="10" rx="1.5"/><path d="M7 12h10"/>',
  },
  excel: {
    bg: '#EFF6FF',
    stroke: '#0F294A',
    paths: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18M15 3v18"/>',
  },
  map: {
    bg: '#FFFBEB',
    stroke: '#C88A2E',
    paths: '<path d="M12 21s-6-5.6-6-10.5a6 6 0 1 1 12 0C18 15.4 12 21 12 21z"/><circle cx="12" cy="10.5" r="2.2"/>',
  },
  doc: {
    bg: '#F0FDFA',
    stroke: '#0D9488',
    paths: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h5"/>',
  },
  bot: {
    bg: '#CCFBF1',
    stroke: '#0F766E',
    paths: '<rect x="4" y="7" width="16" height="12" rx="3"/><path d="M12 3v4M9 12h.01M15 12h.01M9 16h6"/>',
  },
  user_check: {
    bg: '#FEF3C7',
    stroke: '#B45309',
    paths: '<circle cx="9" cy="7" r="4"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><path d="m16 11 2 2 4-4"/>',
  },
  cloud: {
    bg: '#F0FDFA',
    stroke: '#0D9488',
    paths: '<path d="M6.5 19h11a4.5 4.5 0 0 0 .9-8.9A6 6 0 0 0 6.8 9.2 4 4 0 0 0 6.5 19z"/>',
  },
  server: {
    bg: '#EFF6FF',
    stroke: '#0F294A',
    paths: '<rect x="3" y="4" width="18" height="6" rx="1.5"/><rect x="3" y="14" width="18" height="6" rx="1.5"/><circle cx="7" cy="7" r="1"/><circle cx="7" cy="17" r="1"/><path d="M11 7h6M11 17h6"/>',
  },
  handshake: {
    bg: '#FFFBEB',
    stroke: '#C88A2E',
    paths: '<path d="M16 6l4 4-6.5 6.5a2 2 0 0 1-2.8 0L8 13.8"/><path d="M8 6L4 10l3.5 3.5"/><path d="m11 9 2-2a2.5 2.5 0 0 1 3.5 0L18 8.5"/><path d="m8 14 2 2"/>',
  },
  check_circle: {
    bg: '#F0FDFA',
    stroke: '#0D9488',
    paths: '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.5 2.5 4.5-5"/>',
  },
  rocket: {
    bg: '#EFF6FF',
    stroke: '#0F294A',
    paths: '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>',
  },
};

export function buildExecutiveCoverBgSvg(paletteId: HtmlPaletteId = 'mid'): string {
  const theme = HTML_DECK_THEMES[HtmlPaletteIdSchema.parse(paletteId)];
  return `<svg width="2560" height="1440" viewBox="0 0 2560 1440" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bgGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${theme.navyDark}"/>
      <stop offset="52%" stop-color="${theme.navy}"/>
      <stop offset="100%" stop-color="${theme.navyMid}"/>
    </linearGradient>
    <radialGradient id="accentGlow" cx="82%" cy="34%" r="44%">
      <stop offset="0%" stop-color="${theme.accent}" stop-opacity="0.28"/>
      <stop offset="55%" stop-color="${theme.accent}" stop-opacity="0.08"/>
      <stop offset="100%" stop-color="${theme.accent}" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="goldGlow" cx="72%" cy="76%" r="36%">
      <stop offset="0%" stop-color="${theme.gold}" stop-opacity="0.18"/>
      <stop offset="60%" stop-color="${theme.gold}" stop-opacity="0.04"/>
      <stop offset="100%" stop-color="${theme.gold}" stop-opacity="0"/>
    </radialGradient>
    <pattern id="grid" width="80" height="80" patternUnits="userSpaceOnUse">
      <path d="M 80 0 L 0 0 0 80" fill="none" stroke="#93C5FD" stroke-opacity="0.045" stroke-width="1.2"/>
    </pattern>
    <clipPath id="rightZone"><rect x="1150" y="0" width="1410" height="1440"/></clipPath>
  </defs>
  <rect width="2560" height="1440" fill="url(#bgGrad)"/>
  <rect width="2560" height="1440" fill="url(#accentGlow)"/>
  <rect width="2560" height="1440" fill="url(#goldGlow)"/>
  <g clip-path="url(#rightZone)"><rect x="1150" y="0" width="1410" height="1440" fill="url(#grid)"/></g>
  <rect x="0" y="0" width="14" height="1440" fill="${theme.accent}"/>
  <rect x="0" y="0" width="14" height="420" fill="${theme.gold}"/>
  <g fill="none">
    <circle cx="2060" cy="640" r="240" stroke="${theme.accentMint}" stroke-opacity="0.16" stroke-width="2"/>
    <circle cx="2060" cy="640" r="390" stroke="${theme.accentMint}" stroke-opacity="0.13" stroke-width="1.5" stroke-dasharray="10 12"/>
    <circle cx="2060" cy="640" r="550" stroke="#93C5FD" stroke-opacity="0.10" stroke-width="1.5"/>
    <circle cx="2060" cy="640" r="730" stroke="${theme.gold}" stroke-opacity="0.11" stroke-width="1.5" stroke-dasharray="16 14"/>
  </g>
  <g>
    <rect x="1690" y="290" width="520" height="320" rx="22" fill="${theme.navyMid}" fill-opacity="0.55" stroke="${theme.accentMint}" stroke-opacity="0.24" stroke-width="2"/>
    <rect x="1730" y="340" width="190" height="16" rx="8" fill="${theme.accentMint}" fill-opacity="0.35"/>
    <rect x="1730" y="376" width="320" height="12" rx="6" fill="#94A3B8" fill-opacity="0.22"/>
    <rect x="1730" y="404" width="260" height="12" rx="6" fill="#94A3B8" fill-opacity="0.16"/>
    <rect x="1730" y="510" width="36" height="60" rx="6" fill="#38BDF8" fill-opacity="0.28"/>
    <rect x="1784" y="482" width="36" height="88" rx="6" fill="${theme.accentMint}" fill-opacity="0.38"/>
    <rect x="1838" y="454" width="36" height="116" rx="6" fill="${theme.accentMint}" fill-opacity="0.55"/>
    <rect x="1892" y="430" width="36" height="140" rx="6" fill="${theme.goldBright}" fill-opacity="0.65"/>
    <rect x="1820" y="680" width="540" height="290" rx="22" fill="${theme.navy}" fill-opacity="0.72" stroke="${theme.goldBright}" stroke-opacity="0.28" stroke-width="2"/>
    <rect x="1860" y="730" width="150" height="16" rx="8" fill="${theme.goldBright}" fill-opacity="0.45"/>
    <rect x="1860" y="766" width="380" height="12" rx="6" fill="#CBD5E1" fill-opacity="0.20"/>
    <rect x="1860" y="794" width="310" height="12" rx="6" fill="#CBD5E1" fill-opacity="0.14"/>
    <path d="M 1860 910 L 1950 875 L 2040 890 L 2140 835 L 2260 800" fill="none" stroke="${theme.accentMint}" stroke-width="4" stroke-opacity="0.65" stroke-linecap="round"/>
    <circle cx="1950" cy="875" r="7" fill="${theme.accentMint}"/>
    <circle cx="2040" cy="890" r="7" fill="${theme.accentMint}"/>
    <circle cx="2140" cy="835" r="7" fill="${theme.goldBright}"/>
    <circle cx="2260" cy="800" r="9" fill="${theme.goldBright}"/>
  </g>
</svg>`;
}

export function buildCircleIconSvg(iconName: string, overrideBg?: string, overrideStroke?: string): string {
  if (!Object.hasOwn(ICON_SPECS, iconName)) throw new Error(`Unknown built-in icon: ${iconName}`);
  const spec = ICON_SPECS[iconName]!;
  const bg = iconColor(overrideBg ?? spec.bg);
  const stroke = iconColor(overrideStroke ?? spec.stroke);
  return `<svg width="140" height="140" viewBox="0 0 140 140" xmlns="http://www.w3.org/2000/svg">
  <circle cx="70" cy="70" r="66" fill="${bg}"/>
  <g transform="translate(34, 34) scale(3)" fill="none" stroke="${stroke}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${spec.paths}</g>
</svg>`;
}

function iconColor(value: string): string {
  const color = HexColorSchema.safeParse(value);
  if (!color.success) throw new Error('Icon color must be a six-digit hexadecimal value');
  return '#' + color.data.replace(/^#/, '');
}

export async function renderCoverBgPng(paletteId: HtmlPaletteId = 'mid', customSvg?: string): Promise<Buffer> {
  if (customSvg !== undefined) throw new Error('Custom SVG is unsupported. Use a built-in cover.');
  const svg = buildExecutiveCoverBgSvg(paletteId);
  return sharp(Buffer.from(svg, 'utf8')).resize(2560, 1440, { fit: 'fill' }).png().toBuffer();
}

export async function renderCircleIconPng(options: {
  iconName?: string;
  svgMarkup?: string;
  bgColor?: string;
  strokeColor?: string;
}): Promise<Buffer> {
  if (options.svgMarkup !== undefined) throw new Error('Custom SVG is unsupported. Use a built-in icon.');
  const svg = buildCircleIconSvg(options.iconName ?? 'sparkles', options.bgColor, options.strokeColor);
  return sharp(Buffer.from(svg, 'utf8')).resize(140, 140, { fit: 'fill' }).png().toBuffer();
}
