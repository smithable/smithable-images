// The heavy picture work in a container (docker/pictures): enlarging and cutting out, on an NVIDIA card.
// docker/pictures/run.sh starts it with the folders mounted; README.md, "On the computer with the NVIDIA card".
//
// One run does one job for one source: a checkout of this repository, or a stage outside Git (README.md, "Weekly
// queue"). Only that source's folders are mounted, so two sources never mix. The source is read-only. Pictures go to /results/<job>/, one line each to /progress/<job>/results.jsonl once they are
// written: a stopped run is continued by the next, which skips what has a line. A line names its source (kind, id and
// sha256), its files with their sha256, and how they were made (`made`: program, model, runtime and settings).
//
// Usage: node scripts/picture-box.mjs enlarge|cutout --source checkout|stage
//          [--device cuda|cpu] [--max-seconds N] [--limit N] [--only id,id] [--dry-run]
//        node scripts/picture-box.mjs check [--device cuda|cpu]   both models on a drawn picture, with times
// Exit codes: 0 done or stopped at the time cap, 1 something failed, 3 no usable card, 130 interrupted.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import sharp from "sharp";
import { checkWeights, cutEntry, cutOut, libraryEntries as cutoutEntries, localModel, queue as cutoutQueue, rowsOf } from "./cutout.mjs";
import { card, enlarge4x, openModel, PAD, TILE } from "./onnx.mjs";
import { current, enlarge, libraryEntries, needs, queue } from "./upscale.mjs";
import { positive, privateEntries } from "./upscale-weekly.mjs";

const MODELS = process.env.PICTURE_MODELS ?? "/opt/models";
const ENLARGE_MODEL = join(MODELS, "realesrgan-x4plus.onnx");
const CUTOUT_MODEL = join(MODELS, "birefnet-lite.onnx");

// A folder belongs to the kind of source that first used it.
function claim(dir, source) {
  const file = join(dir, "SOURCE");
  if (!existsSync(file)) writeFileSync(file, `${source}\n`, { flag: "wx" });
  const owner = readFileSync(file, "utf8").trim();
  if (owner !== source) throw new Error(`${dir} holds a ${owner}'s work. Give the ${source} its own folder.`);
}

// What is left to do: { found, todo }. An entry that cannot be read is in todo with its error.
async function plan(job, source, root, rows, signal) {
  const open = source === "checkout";
  if (job === "cutout") {
    const entries = open ? cutoutEntries(undefined, root) : await privateEntries(root, signal, true);
    return { found: entries.length, todo: [...entries.filter((e) => e.error), ...cutoutQueue(entries.filter((e) => !e.error), rows)] };
  }
  const key = open ? (e) => e.sha256 : (e) => `${e.kind}/${e.id}:${e.sha256}`;
  const entries = open ? await libraryEntries(join(root, "images"), true, root) : await privateEntries(root, signal);
  const wanted = entries.filter((e) => !e.error && needs(e)), broken = entries.filter((e) => e.error);
  return { found: wanted.length + broken.length, todo: [...broken, ...queue(wanted, current(rows, key), key)] };
}

const hashOf = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

async function worker(job, device) {
  const made = (model, file, runtime, settings) => ({ program: `smithable-images ${process.env.PICTURES_REVISION || "unknown"}`, model, modelSha256: hashOf(file), runtime, settings });
  if (job === "cutout") {
    const infer = await localModel(await checkWeights(CUTOUT_MODEL), { device });
    const how = made("BiRefNet lite", CUTOUT_MODEL, infer.runtime, { input: 1024, edge: -1, quality: 92 });
    return async (e, out) => ({ ...(await cutEntry(e, infer, out)), engine: `onnx-${device}`, made: how });
  }
  const run = await openModel(ENLARGE_MODEL, { device });
  const scaler = { name: `onnx-${device}`, work: join(tmpdir(), "enlarge"), run: (src, dst, options) => enlarge4x(run, src, dst, options) };
  const how = made("Real-ESRGAN x4plus", ENLARGE_MODEL, run.runtime, { scale: 4, tile: TILE, pad: PAD, quality: 92, copiesQuality: 82 });
  return async (e, out, signal) => ({ ...(await enlarge(e, out, { scaler, signal })), made: how });
}

// `make` gives the function that does one entry; the tests give their own.
export async function work(job, values, signal, counts, say, make = worker) {
  const { source, device } = values;
  const progress = join(values.progress, job), journal = join(progress, "results.jsonl");
  const text = existsSync(journal) ? readFileSync(journal, "utf8") : "";
  const { found, todo: all } = await plan(job, source, values.in, rowsOf(text), signal);
  const only = values.only?.split(",");
  const todo = all.filter((e) => !only || only.includes(e.id)).slice(0, positive(values.limit, "--limit", Infinity));
  Object.assign(counts, { found, todo: todo.length });
  if (values["dry-run"]) return todo.forEach((e) => say(`${e.kind}/${e.id}${e.error ? ": cannot be read" : ""}`));
  for (const dir of [values.out, values.progress]) claim(dir, source);
  if (!todo.length) return;
  const one = await make(job, device);
  const out = join(values.out, job);
  for (const dir of [out, progress]) mkdirSync(dir, { recursive: true });
  // A last line cut short by a stopped run is closed, so the next one stands alone.
  if (text && !text.endsWith("\n")) appendFileSync(journal, "\n");
  for (const e of todo) {
    if (signal.aborted) return;
    try {
      if (e.error) throw e.error;
      if (source === "checkout" && hashOf(e.file) !== e.sha256)
        throw new Error("the file is not the one index.json names");
      const row = await one(e, out, signal);
      const names = row.status === "done" ? ["", ...(row.widths ?? []).map((w) => `-${w}`)].map((w) => `${e.kind}/${e.id}${w}.webp`) : [];
      row.files = Object.fromEntries(names.map((name) => [name, hashOf(join(out, name))]));
      appendFileSync(journal, `${JSON.stringify(row)}\n`);
      counts[row.status]++;
      say(`${row.status} ${e.kind}/${e.id} ${row.seconds}s${row.why ? `: ${row.why}` : ""}`);
    } catch (error) {
      if (signal.aborted) return;
      counts.failed++;
      appendFileSync(join(progress, "errors.jsonl"), `${JSON.stringify({ id: e.id, kind: e.kind, error: String(error.message ?? error), at: new Date().toISOString() })}\n`);
      say(`failed ${e.kind}/${e.id}: ${error.message ?? error}`);
    }
  }
}

// Both models on a drawn picture. On the card its results are compared with the processor's.
async function check(device) {
  const dir = mkdtempSync(join(tmpdir(), "check-"));
  try {
    const src = join(dir, "drawn.png");
    await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><rect width="320" height="240" fill="#d8e4ee"/>
      <rect x="110" y="60" width="100" height="130" rx="14" fill="#b4472f"/><circle cx="160" cy="105" r="26" fill="#f3d27a"/><path d="M120 170h80" stroke="#222" stroke-width="4"/></svg>`)).png().toFile(src);
    const results = {};
    for (const d of new Set([device, "cpu"])) {
      const big = join(dir, `${d}.png`);
      const run = await openModel(ENLARGE_MODEL, { device: d });
      const infer = await localModel(await checkWeights(CUTOUT_MODEL), { device: d });
      const time = async (f) => { await f(); const t = performance.now(); const value = await f(); return [value, ((performance.now() - t) / 1000).toFixed(1)]; };
      const [, enlarging] = await time(() => enlarge4x(run, src, big));
      const [cut, cutting] = await time(() => cutOut(src, infer));
      if (!cut.bytes) throw new Error(`The drawn object was not cut out on ${d}: ${cut.why}.`);
      results[d] = { big: await sharp(big).raw().toBuffer(), cut: await sharp(cut.bytes).extractChannel(3).raw().toBuffer() };
      console.log(`${d}: enlarging ${enlarging}s, cutting out ${cutting}s`);
    }
    if (device === "cpu") return;
    for (const part of ["big", "cut"]) {
      const a = results[device][part], b = results.cpu[part];
      let sum = 0;
      for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
      const mean = sum / a.length;
      console.log(`${part === "big" ? "enlarged picture" : "cut-out's edge"}: ${mean.toFixed(3)} of 255 from the processor's`);
      if (!(mean < 1)) throw new Error("The card's result differs from the processor's. Do not use it.");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    source: { type: "string" }, device: { type: "string", default: "cuda" }, "max-seconds": { type: "string" }, limit: { type: "string" },
    only: { type: "string" }, "dry-run": { type: "boolean" },
    in: { type: "string", default: "/source" }, out: { type: "string", default: "/results" }, progress: { type: "string", default: "/progress" },
  } });
  const [job] = positionals;
  if (positionals.length !== 1 || !["enlarge", "cutout", "check"].includes(job)) throw new Error("Name one job: enlarge, cutout or check.");
  if (!["cuda", "cpu"].includes(values.device)) throw new Error("--device is cuda or cpu.");
  if (job !== "check" && !["checkout", "stage"].includes(values.source)) throw new Error("--source is checkout or stage.");
  const seconds = positive(values["max-seconds"], "--max-seconds", 3600);
  if (seconds > 86400) throw new Error("--max-seconds is at most 86400.");
  if (!values["dry-run"]) {
    if (values.device === "cuda") {
      try {
        console.log(`On the card: ${card()}`);
      } catch (error) {
        console.error(error.message);
        process.exitCode = 3;
        return;
      }
    } else console.log("On the processor, as asked: this is slow.");
  }
  if (job === "check") return check(values.device);
  const stop = new AbortController();
  const cap = new Error("time cap reached"), interrupted = new Error("interrupted");
  const timer = setTimeout(() => stop.abort(cap), seconds * 1000);
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(name, () => stop.abort(interrupted));
  const counts = { found: 0, todo: 0, done: 0, refused: 0, outlier: 0, failed: 0 };
  // A stage's names stay in its own journal; what is printed has counts only.
  const say = values.source === "checkout" ? console.log : () => {};
  try {
    await work(job, values, stop.signal, counts, say);
  } finally {
    clearTimeout(timer);
  }
  const { found, todo, done, refused, outlier, failed } = counts;
  console.log(`${job}, ${values.source}: found ${found} · to do ${todo} · done ${done} · refused ${refused} · outliers ${outlier} · failed ${failed} · left ${todo - done - refused - outlier}`);
  if (stop.signal.aborted) console.log(`Stopped: ${stop.signal.reason.message}. The next run goes on from here.`);
  if (failed) process.exitCode = 1;
  if (stop.signal.reason === interrupted) process.exitCode = 130;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
