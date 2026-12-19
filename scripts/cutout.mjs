// Cuts the object out of a picture with a local model (BiRefNet lite, MIT), one picture at a time on the CPU.
//
// Only manifest entries marked `cutout: true` are cut. A cut-out is written to images/cutouts/<kind>/<id>.webp
// with its alpha, and one line per picture goes to images/cutouts/results.jsonl as it goes; a rerun skips a source
// whose last line there (by kind and id) has its sha256. A picture whose object runs off the frame is refused, as the cut-out would
// have a flat side there, and so is one where nothing is found.
//
// Nothing is downloaded: the model's weights are a file on the machine, CUTOUT_WEIGHTS or the path below, checked
// by their sha256. While a gate runs the run stops, giving back the model's memory; run it again later.
//
// Usage: node scripts/cutout.mjs [--limit N] [--only id,id] [--dry-run]
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, setPriority } from "node:os";
import { dirname, join, resolve } from "node:path";
import sharp from "sharp";
import { parse } from "yaml";
import { encodedPicture } from "./image-provenance.mjs";
import { openModel } from "./onnx.mjs";
import { gateRunning } from "./upscale.mjs";

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "..");
const OUT = join(ROOT, "images", "cutouts");
const RESULTS = join(OUT, "results.jsonl");
export const SHA256 = "5600024376f572a557870a5eb0afb1e5961636bef4e1e22132025467d0f03333";
const SIZE = 1024;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];
// A side of the picture counts as touched when more than this share of its pixels is more than half opaque.
const FRAME_SHARE = 0.02;
// Less than this share of the picture opaque is no object.
const EMPTY_SHARE = 0.005;

export const weightsPath = (env = process.env) => env.CUTOUT_WEIGHTS || join(homedir(), ".local/share/smithable/models/birefnet-lite.onnx");

export async function checkWeights(path, sha256 = SHA256) {
  if (!existsSync(path)) throw new Error(`No model weights at ${path}. Put the BiRefNet lite ONNX file there, or name it in CUTOUT_WEIGHTS; nothing is downloaded.`);
  const hash = createHash("sha256");
  for await (const part of createReadStream(path)) hash.update(part);
  const found = hash.digest("hex");
  if (found !== sha256) throw new Error(`${path} is not the expected model: sha256 ${found}, expected ${sha256}.`);
  return path;
}

// The model's input: RGB at SIZE x SIZE, normalised, one plane per channel.
export async function inputOf(file) {
  const rgb = await sharp(file).removeAlpha().toColourspace("srgb").resize(SIZE, SIZE, { fit: "fill" }).raw().toBuffer();
  const n = SIZE * SIZE;
  const data = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) data[c * n + i] = (rgb[i * 3 + c] / 255 - MEAN[c]) / STD[c];
  return data;
}

// The model's first n values as an alpha byte each. Values outside 0..1 are logits and go through a sigmoid.
export function maskOf(raw, n = SIZE * SIZE) {
  if (raw.length < n) throw new Error(`The model gave ${raw.length} values, expected ${n}.`);
  let logits = false;
  for (let i = 0; i < n && !logits; i++) logits = raw[i] < -0.01 || raw[i] > 1.01;
  const mask = Buffer.alloc(n);
  for (let i = 0; i < n; i++) mask[i] = Math.max(0, Math.min(255, Math.round((logits ? 1 / (1 + Math.exp(-raw[i])) : raw[i]) * 255)));
  return mask;
}

// Why a mask makes no usable cut-out, or null.
export function refusal(alpha, width, height) {
  const opaque = (x, y) => alpha[y * width + x] > 127;
  const share = (count, at) => {
    let hit = 0;
    for (let i = 0; i < count; i++) if (at(i)) hit++;
    return hit / count;
  };
  const sides = {
    top: share(width, (x) => opaque(x, 0)), bottom: share(width, (x) => opaque(x, height - 1)),
    left: share(height, (y) => opaque(0, y)), right: share(height, (y) => opaque(width - 1, y)),
  };
  const touched = Object.keys(sides).filter((side) => sides[side] > FRAME_SHARE);
  if (touched.length) return `the object runs off the frame (${touched.join(", ")})`;
  return share(width * height, (i) => alpha[i] > 127) < EMPTY_SHARE ? "no object found" : null;
}

// Takes one pixel off the object's edge (the lowest of each 3x3), where the old background's colour shows.
export function shrink(alpha, width, height) {
  const out = Buffer.alloc(alpha.length);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      let low = 255;
      for (let j = Math.max(0, y - 1); j <= Math.min(height - 1, y + 1); j++)
        for (let i = Math.max(0, x - 1); i <= Math.min(width - 1, x + 1); i++) low = Math.min(low, alpha[j * width + i]);
      out[y * width + x] = low;
    }
  return out;
}

// The cut-out of one picture as WebP bytes, or why there is none. `infer` takes the model's input and gives its output.
export async function cutOut(file, infer, generated = false) {
  const { data: rgb, info } = await sharp(file).removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const mask = maskOf(await infer(await inputOf(file)));
  const alpha = await sharp(mask, { raw: { width: SIZE, height: SIZE, channels: 1 } }).resize(width, height, { fit: "fill" }).extractChannel(0).raw().toBuffer();
  const why = refusal(alpha, width, height);
  if (why) return { why };
  // From raw RGB: an alpha joined to a decoded picture would be stripped again by its removeAlpha.
  const output = sharp(rgb, { raw: { width, height, channels: 3 } })
    .joinChannel(shrink(alpha, width, height), { raw: { width, height, channels: 1 } })
    .webp({ quality: 92, alphaQuality: 100, effort: 6 });
  return { bytes: await encodedPicture(output, generated, file) };
}

// The entries marked for a cut-out whose source has no result yet. Only a picture's last line counts: its file is named
// by its id, so a later source's cut, or its refusal, has replaced an earlier one's.
export function queue(entries, rows) {
  const last = new Map(rows.map((r) => [`${r.kind}/${r.id}`, r.sha256]));
  return entries.filter((e) => e.cutout === true && last.get(`${e.kind}/${e.id}`) !== e.sha256).sort((a, b) => a.id.localeCompare(b.id));
}

// The result lines; one cut short by a stopped run is no result, and its picture is cut again.
export function rowsOf(text) {
  return text.split("\n").flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });
}

export function limitOf(argv) {
  const i = argv.indexOf("--limit");
  if (i < 0) return Infinity;
  const n = Number(argv[i + 1]);
  if (!Number.isInteger(n) || n < 1) throw new Error("--limit takes a whole number, 1 or more.");
  return n;
}

export function cutoutInput(root, entry, sourceHash) {
  if (sourceHash === undefined)
    return { ...entry, file: join(root, "images", entry.kind, `${entry.id}.webp`) };
  if (typeof sourceHash !== "string" || !/^[a-f0-9]{64}$/.test(sourceHash))
    throw new Error(`${entry.id}: cutout-source-sha256 must be a SHA-256 hash`);
  const file = join(root, "images", "cutout-inputs", `${sourceHash}.webp`);
  if (!existsSync(file)) return { ...entry, error: "missing pinned cut-out input" };
  if (createHash("sha256").update(readFileSync(file)).digest("hex") !== sourceHash)
    throw new Error(`${entry.id}: cut-out input does not match its SHA-256 hash`);
  return { ...entry, file, sha256: sourceHash };
}

export function libraryEntries(only, root = ROOT) {
  const index = JSON.parse(readFileSync(join(root, "index.json"), "utf8"));
  const marked = new Map(parse(readFileSync(join(root, "manifest.yml"), "utf8")).images.filter((m) => m.cutout === true).map((m) => [m.id, m]));
  return index.filter((x) => marked.has(x.id) && (!only || only.includes(x.id)))
    .map((x) => cutoutInput(root, { ...x, cutout: true }, marked.get(x.id)["cutout-source-sha256"]))
    .filter((x) => x.error || existsSync(x.file));
}

// The real model.
export async function localModel(path, options) {
  const run = await openModel(path, options);
  return Object.assign((data) => run(data, [1, 3, SIZE, SIZE]), { runtime: run.runtime });
}

// Cuts one entry out into `out` and gives its result line. A changed source that is refused leaves no cut of the old one.
export async function cutEntry(e, infer, out = OUT) {
  const t0 = Date.now();
  const { bytes, why } = await cutOut(e.file, infer, e.generated);
  const file = join(out, e.kind, `${e.id}.webp`);
  if (!bytes) rmSync(file, { force: true });
  else {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, bytes);
    renameSync(`${file}.tmp`, file);
  }
  return { id: e.id, kind: e.kind, sha256: e.sha256, status: why ? "refused" : "done", why, seconds: Math.round((Date.now() - t0) / 1000), at: new Date().toISOString() };
}

async function main() {
  const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
  const text = existsSync(RESULTS) ? readFileSync(RESULTS, "utf8") : "";
  const rows = rowsOf(text);
  const only = arg("--only")?.split(",");
  const entries = libraryEntries(only);
  const missing = entries.filter((e) => e.error);
  for (const e of missing) console.error(`error ${JSON.stringify([e.kind, e.id])}: ${e.error}`);
  if (missing.length) {
    console.error(`${missing.length} pinned cut-out input(s) missing; work is incomplete.`);
    process.exitCode = 1;
  }
  const todo = queue(entries.filter((e) => !e.error), rows).slice(0, limitOf(process.argv));
  console.log(`${todo.length} to cut out`);
  if (process.argv.includes("--dry-run")) return todo.forEach((e) => console.log(e.kind, e.id));
  if (!todo.length) return;
  const busy = () => {
    const gate = gateRunning();
    if (gate) console.log("A gate runs: stopping. Run again when it has ended.");
    return gate;
  };
  if (busy()) return;
  setPriority(19);
  const infer = await localModel(await checkWeights(weightsPath()));
  mkdirSync(OUT, { recursive: true });
  // A cut-short last line is closed, so the next one stands alone.
  if (text && !text.endsWith("\n")) appendFileSync(RESULTS, "\n");
  for (const e of todo) {
    if (busy()) return;
    try {
      const row = await cutEntry(e, infer);
      appendFileSync(RESULTS, `${JSON.stringify(row)}\n`);
      console.log(`${row.status} ${e.id}${row.why ? `: ${row.why}` : ""}`);
    } catch (err) {
      console.log(`error ${e.id}: ${err.message ?? err}`);
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] === new URL(import.meta.url).pathname) await main();
