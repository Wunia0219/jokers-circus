import {inflateSync} from 'node:zlib';

export function decodeGlyphs(masks) {
  return Object.fromEntries(Object.entries(masks).map(([char, [advance, data]]) =>
    [char, {advance, alpha: inflateSync(Buffer.from(data, 'base64'))}]));
}

// Receipts use packed RGB. Win cards include a PNG filter byte at each row start.
export function drawGlyphs(pixels, glyphs, {offset, stride, glyphHeight, scaledHeight, scale, color}) {
  let advance = 0;
  for (const glyph of glyphs) {
    const left = Math.round(advance * scale);
    advance += glyph.advance;
    const right = Math.round(advance * scale);
    for (let dy = 0; dy < scaledHeight; dy++) {
      const sy = Math.floor(dy * glyphHeight / scaledHeight);
      for (let dx = left; dx < right; dx++) {
        const sx = Math.floor((dx - left) * glyph.advance / (right - left));
        const opacity = glyph.alpha[sy * glyph.advance + sx] / 255;
        if (opacity === 0) continue;
        const pos = offset + dy * stride + dx * 3;
        for (let c = 0; c < 3; c++) pixels[pos + c] += Math.round((color[c] - pixels[pos + c]) * opacity);
      }
    }
  }
}
