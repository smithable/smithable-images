import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { wideSheet } from "./wide-sheet.mjs";

// Cream paper with a dark block at its right: what a drawing with a bare upper left is to the script.
const paper = { r: 250, g: 246, b: 236 };
const block = await sharp({ create: { width: 200, height: 300, channels: 3, background: "#203040" } }).png().toBuffer();
const drawing = await sharp({ create: { width: 600, height: 500, channels: 3, background: paper } })
  .composite([{ input: block, left: 380, top: 180 }])
  .png()
  .toBuffer();

test("the drawing stands untouched at the right of a wider sheet of its own paper", async () => {
  const sheet = await wideSheet(drawing, 1000);
  const { data, info } = await sharp(sheet).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [1000, 500]);
  const at = (x, y) => [...data.subarray((y * 1000 + x) * 3, (y * 1000 + x) * 3 + 3)];
  for (const [x, y] of [[0, 0], [300, 499], [390, 250]]) assert.deepEqual(at(x, y), [250, 246, 236]);
  assert.deepEqual(at(400 + 380 + 100, 180 + 100), [0x20, 0x30, 0x40]);
  assert.ok(sheet.equals(await wideSheet(drawing, 1000)), "the same bytes every time");
});

test("a sheet no wider than its drawing, or a drawing without room for a patch of paper, is refused", async () => {
  await assert.rejects(wideSheet(drawing, 600), /wider than its drawing/);
  const small = await sharp(drawing).resize(200, 160).png().toBuffer();
  await assert.rejects(wideSheet(small, 1000), /too small/);
});
