#!/usr/bin/env node
// Sets a drawing at the right of a wider sheet of its own paper, so a headline has a quiet left side; nothing is drawn anew.
//   node scripts/wide-sheet.mjs <drawing> <out.webp> [width, 2000]
// The paper is the drawing's own bare wall (its upper left), mirrored over the sheet, so it suits a drawing whose
// upper left is bare paper. The drawing's left edge is let out over it unevenly, as a wash dries.
import sharp from "sharp";
const [src, out, width = "2000"] = process.argv.slice(2);
const W = Number(width);
const { data: d, info: { width: w, height: h } } = await sharp(src).removeAlpha().raw().toBuffer({ resolveWithObject: true });
const px = Buffer.alloc(W * h * 3), left = W - w;
// The bare wall: 260 by 330 from (10, 80), clear of the plant and the ceiling; its mean, and each pixel's own grain against a blurred copy of it.
const pw = 260, ph = 330, x0 = 10, y0 = 80;
const patch = await sharp(src).removeAlpha().extract({ left: x0, top: y0, width: pw, height: ph }).toBuffer();
const fine = await sharp(patch).raw().toBuffer(), soft = await sharp(patch).blur(12).raw().toBuffer();
const mean = [0, 1, 2].map((c) => { let s = 0; for (let i = c; i < fine.length; i += 3) s += fine[i]; return s / (fine.length / 3); });
const mirror = (v, n) => { const m = v % (2 * n); return m < n ? m : 2 * n - 1 - m; };
// A slow noise from a few sines, the same every run, for the uneven edge.
const wave = (y) => 26 * Math.sin(y / 37) + 17 * Math.sin(y / 13 + 1.3) + 9 * Math.sin(y / 5.1 + 0.4);
const step = (t) => { const v = Math.min(1, Math.max(0, t)); return v * v * (3 - 2 * v); };
for (let y = 0; y < h; y++) for (let x = 0; x < W; x++) {
  const i = (mirror(y, ph) * pw + mirror(x, pw)) * 3, sx = x - left, o = (y * W + x) * 3;
  const a = sx < 0 ? 0 : step((sx - 45 - wave(y)) / 150), s = (y * w + Math.max(0, sx)) * 3;
  for (let c = 0; c < 3; c++) {
    const paper = mean[c] + fine[i + c] - soft[i + c];
    px[o + c] = Math.max(0, Math.min(255, Math.round(paper * (1 - a) + d[s + c] * a)));
  }
}
await sharp(px, { raw: { width: W, height: h, channels: 3 } }).webp({ quality: 86 }).toFile(out);
console.log("paper", mean.map(Math.round).join(","), W, h);
