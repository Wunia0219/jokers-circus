import {inflateSync} from 'node:zlib';
import {frames, fontMasks} from './discord-win-card-art.js';
import {decodeGlyphs, drawGlyphs} from './card-glyphs.js';
import {rgbPng} from './rgb-png.js';

const fonts = Object.fromEntries(Object.entries(fontMasks).map(([size, masks]) => [size, decodeGlyphs(masks)]));

export const winCardFilename = tier => `${tier}-win.png`;

export function renderWinCard(tier, multiplier) {
  const {width, height, fontSize, x, top, maxWidth, color, rows} = frames[tier];
  const scanlines = inflateSync(Buffer.from(rows, 'base64'));
  const stride = width * 3 + 1;
  const glyphs = Array.from(multiplier, char => fonts[fontSize][char]);
  const naturalWidth = glyphs.reduce((sum, glyph) => sum + glyph.advance, 0);
  const scale = Math.min(1, maxWidth / naturalWidth);
  const glyphHeight = fontSize + 12;
  const scaledHeight = Math.ceil(glyphHeight * scale);
  // Scale unusually long multipliers to fit and keep the text baseline fixed.
  const y = top + fontSize - Math.ceil(fontSize * scale);
  drawGlyphs(scanlines, glyphs, {offset: y * stride + 1 + x * 3, stride, glyphHeight, scaledHeight, scale, color});
  return rgbPng(width, height, scanlines);
}
