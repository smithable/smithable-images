import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import sharp from "sharp";
import { checkWeights, cutEntry, cutOut, cutoutInput, libraryEntries, limitOf, maskOf, queue, rowsOf, refusal, shrink, weightsPath } from "./cutout.mjs";

const SIZE = 1024;
// A model that marks a box (in shares of the frame) as the object, as logits.
const box = (x0, y0, x1, y1) => async () => {
  const out = new Float32Array(SIZE * SIZE).fill(-20);
  for (let y = y0 * SIZE; y < y1 * SIZE; y++) out.fill(20, y * SIZE + x0 * SIZE, y * SIZE + x1 * SIZE);
  return out;
};

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), "cutout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function picture(t) {
  const file = join(folder(t), "red.webp");
  await sharp({ create: { width: 64, height: 48, channels: 3, background: "#c00" } }).webp({ lossless: true }).toFile(file);
  return file;
}

test("a cut-out keeps the object, clears the rest and is the same bytes each time", async (t) => {
  const file = await picture(t);
  const { bytes, why } = await cutOut(file, box(0.25, 0.25, 0.75, 0.75));
  assert.equal(why, undefined);
  const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height, info.channels], [64, 48, 4]);
  const alpha = (x, y) => data[(y * 64 + x) * 4 + 3];
  assert.deepEqual([alpha(32, 24), alpha(2, 2)], [255, 0]);
  assert.deepEqual((await cutOut(file, box(0.25, 0.25, 0.75, 0.75))).bytes, bytes);
});

test("an object that runs off the frame, or none at all, makes no cut-out", async (t) => {
  const file = await picture(t);
  assert.deepEqual(await cutOut(file, box(0, 0.25, 0.5, 0.75)), { why: "the object runs off the frame (left)" });
  assert.deepEqual(await cutOut(file, box(0, 0, 0, 0)), { why: "no object found" });
});

test("a few edge pixels are not a touched side", () => {
  const alpha = Buffer.alloc(100 * 100);
  for (let y = 40; y < 60; y++) alpha.fill(255, y * 100 + 40, y * 100 + 60);
  alpha.fill(255, 0, 2);
  assert.equal(refusal(alpha, 100, 100), null);
  alpha.fill(255, 0, 3);
  assert.equal(refusal(alpha, 100, 100), "the object runs off the frame (top)");
});

test("the edge pass takes one pixel off", () => {
  const alpha = Buffer.alloc(25);
  for (let y = 1; y < 4; y++) alpha.fill(255, y * 5 + 1, y * 5 + 4);
  assert.deepEqual([...shrink(alpha, 5, 5)].flatMap((v, i) => (v ? [i] : [])), [12]);
});

test("values between 0 and 1 are taken as they are, others as logits", () => {
  assert.deepEqual([...maskOf([0, 0.5, 1], 3)], [0, 128, 255]);
  assert.deepEqual([...maskOf([-20, 0, 20], 3)], [0, 128, 255]);
  assert.throws(() => maskOf([1], 3), /gave 1 values/);
});

test("the weights are a named file with the expected sha256, never fetched", async (t) => {
  assert.equal(weightsPath({ CUTOUT_WEIGHTS: "/somewhere/model.onnx" }), "/somewhere/model.onnx");
  assert.match(weightsPath({}), /\.local\/share\/smithable\/models\/birefnet-lite\.onnx$/);
  const file = join(folder(t), "model.onnx");
  await assert.rejects(checkWeights(file), /No model weights at .*nothing is downloaded/);
  writeFileSync(file, "weights");
  await assert.rejects(checkWeights(file), /is not the expected model/);
  assert.equal(await checkWeights(file, createHash("sha256").update("weights").digest("hex")), file);
});

test("only marked entries without a result are cut", () => {
  const entries = [{ id: "b", sha256: "2", cutout: true }, { id: "a", sha256: "1", cutout: true }, { id: "plain", sha256: "3" }, { id: "done", sha256: "4", cutout: true }];
  assert.deepEqual(queue(entries, [{ id: "done", sha256: "4", status: "refused" }, { id: "other", sha256: "1" }]).map((e) => e.id), ["a", "b"]);
});

test("a pinned full-frame input is used instead of the library crop and tracked by its own hash", async (t) => {
  const root = folder(t), input = readFileSync(await picture(t));
  const entry = { id: "red", kind: "sample", sha256: "library-crop", cutout: true };
  assert.equal(cutoutInput(root, entry).file, join(root, "images", "sample", "red.webp"));
  const sha256 = createHash("sha256").update(input).digest("hex");
  assert.throws(() => cutoutInput(root, entry, "../other.webp"), /must be a SHA-256 hash/);
  assert.deepEqual(cutoutInput(root, entry, sha256), { ...entry, error: "missing pinned cut-out input" });
  const dir = join(root, "images", "cutout-inputs");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${sha256}.webp`);
  writeFileSync(file, "wrong picture");
  assert.throws(() => cutoutInput(root, entry, sha256), /does not match/);
  writeFileSync(file, input);
  const selected = cutoutInput(root, entry, sha256);
  assert.deepEqual(selected, { ...entry, file, sha256 });
  assert.deepEqual(queue([selected], [{ id: "red", kind: "sample", sha256: entry.sha256 }]), [selected]);
  assert.deepEqual(queue([selected], [{ id: "red", kind: "sample", sha256 }]), []);
});

test("missing pinned input is reported while a later verified input remains usable", async (t) => {
  const root = folder(t), input = readFileSync(await picture(t));
  const good = createHash("sha256").update(input).digest("hex"), absent = "a".repeat(64);
  const file = join(root, "images", "cutout-inputs", `${good}.webp`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, input);
  writeFileSync(join(root, "index.json"), JSON.stringify([{ id: "first", kind: "sample" }, { id: "later", kind: "sample" }]));
  writeFileSync(join(root, "manifest.yml"), `images:\n  - id: first\n    cutout: true\n    cutout-source-sha256: ${absent}\n  - id: later\n    cutout: true\n    cutout-source-sha256: ${good}\n`);
  const entries = libraryEntries(undefined, root);
  assert.equal(entries[0].error, "missing pinned cut-out input");
  assert.equal(entries[1].sha256, good);
  const out = join(root, "output");
  assert.equal((await cutEntry(entries[1], box(0.25, 0.25, 0.75, 0.75), out)).status, "done");
  assert.ok(existsSync(join(out, "sample", "later.webp")));
  cpSync(resolve("scripts"), join(root, "scripts"), { recursive: true });
  symlinkSync(resolve("node_modules"), join(root, "node_modules"), "dir");
  const run = spawnSync(process.execPath, [join(root, "scripts", "cutout.mjs"), "--dry-run"], { encoding: "utf8" });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /first.*missing pinned cut-out input/);
  assert.match(run.stderr, /1 pinned cut-out input\(s\) missing; work is incomplete/);
  assert.match(run.stdout, /sample later/);
  writeFileSync(join(root, "images", "cutout-inputs", `${absent}.webp`), "wrong");
  assert.throws(() => libraryEntries(undefined, root), /does not match its SHA-256 hash/);
  writeFileSync(join(root, "manifest.yml"), `images:\n  - id: first\n    cutout: true\n    cutout-source-sha256: ${good}\n  - id: later\n    cutout: true\n    cutout-source-sha256: ${good}\n`);
  assert.deepEqual(libraryEntries(undefined, root).map((e) => e.sha256), [good, good]);
  const complete = spawnSync(process.execPath, [join(root, "scripts", "cutout.mjs"), "--dry-run"], { encoding: "utf8" });
  assert.equal(complete.status, 0, complete.stderr);
});

test("a cut-short result line is left out, and a bad limit refused", () => {
  assert.deepEqual(rowsOf('{"id":"a"}\n{"id":'), [{ id: "a" }]);
  assert.equal(limitOf([]), Infinity);
  assert.equal(limitOf(["--limit", "2"]), 2);
  for (const bad of [["--limit"], ["--limit", "0"], ["--limit", "x"]]) assert.throws(() => limitOf(bad), /whole number/);
});
