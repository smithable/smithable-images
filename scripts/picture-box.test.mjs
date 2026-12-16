import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import sharp from "sharp";
import { card, enlarge4x, INPUT, PAD } from "./onnx.mjs";
import { work } from "./picture-box.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const sha = (data) => createHash("sha256").update(data).digest("hex");

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), "picture-box-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A model that makes each pixel 4x4 pixels, and counts its runs.
function repeat() {
  const run = async (input) => {
    run.times++;
    const side = INPUT * 4, out = new Float32Array(3 * side * side);
    for (let c = 0; c < 3; c++) for (let y = 0; y < side; y++) for (let x = 0; x < side; x++)
      out[c * side * side + y * side + x] = input[c * INPUT * INPUT + (y >> 2) * INPUT + (x >> 2)];
    return out;
  };
  run.times = 0;
  return run;
}

test("the tiles join without a seam or a shift, also at the picture's far edges", async (t) => {
  const dir = folder(t), width = 401, height = 197;
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 7919) % 256;
  const src = join(dir, "a.png"), dst = join(dir, "b.png");
  await sharp(raw, { raw: { width, height, channels: 3 } }).png().toFile(src);
  const run = repeat();
  await enlarge4x(run, src, dst);
  assert.equal(run.times, 6);
  const { data, info } = await sharp(dst).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [width * 4, height * 4]);
  const want = await sharp(raw, { raw: { width, height, channels: 3 } }).resize(width * 4, height * 4, { kernel: "nearest" }).raw().toBuffer();
  assert.ok(data.equals(want));
  assert.ok(PAD > 0);
});

test("a stop is heard between tiles, and a broken value is no picture", async (t) => {
  const dir = folder(t), src = join(dir, "a.png"), dst = join(dir, "b.png");
  await sharp({ create: { width: 400, height: 10, channels: 3, background: "red" } }).png().toFile(src);
  const stop = new AbortController(), run = repeat();
  await assert.rejects(enlarge4x(async (i) => { stop.abort(); return run(i); }, src, dst, { signal: stop.signal }));
  assert.equal(run.times, 1);
  await assert.rejects(enlarge4x(async () => new Float32Array(3 * (INPUT * 4) ** 2).fill(NaN), src, dst), /no number/);
  assert.equal(existsSync(dst), false);
});

test("a missing card or an old driver is said, never passed over", (t) => {
  const smi = join(folder(t), "smi");
  const says = (line, code = 0) => { writeFileSync(smi, `#!/bin/sh\necho "${line}"\nexit ${code}\n`); chmodSync(smi, 0o700); };
  assert.throws(() => card(join(folder(t), "none")), /No NVIDIA card is visible/);
  says("NVIDIA-SMI has failed", 9);
  assert.throws(() => card(smi), /No NVIDIA card is visible/);
  says("NVIDIA GeForce RTX 5050, 572.16, 8151 MiB");
  assert.throws(() => card(smi), /580 or newer/);
  says("NVIDIA GeForce RTX 5050, 581.42, 8151 MiB");
  assert.match(card(smi), /RTX 5050/);
});

test("without a card the program ends with 3 and writes nothing", (t) => {
  const dir = folder(t);
  const { status, stderr } = spawnSync(process.execPath, [join(HERE, "picture-box.mjs"), "enlarge", "--source", "checkout", "--in", dir, "--out", join(dir, "out"), "--progress", join(dir, "progress")], { encoding: "utf8", env: { PATH: dir } });
  assert.equal(status, 3);
  assert.match(stderr, /No NVIDIA card is visible/);
  assert.equal(existsSync(join(dir, "out")), false);
});

async function libraries(t) {
  const root = folder(t);
  const picture = (color) => sharp({ create: { width: 60, height: 40, channels: 3, background: color } }).webp({ lossless: true }).toBuffer();
  const open = join(root, "open"), shut = join(root, "shut");
  mkdirSync(join(open, "images", "hero"), { recursive: true });
  const index = [];
  for (const [id, color] of [["one", "red"], ["two", "blue"]]) {
    const bytes = await picture(color);
    writeFileSync(join(open, "images", "hero", `${id}.webp`), bytes);
    index.push({ id, kind: "hero", width: 60, height: 40, sha256: sha(bytes) });
  }
  writeFileSync(join(open, "index.json"), JSON.stringify(index));
  writeFileSync(join(open, "manifest.yml"), "images:\n  - { id: two, cutout: true }\n");
  mkdirSync(join(shut, "stock", "77"), { recursive: true });
  writeFileSync(join(shut, "stock", "77", "original"), await picture("green"));
  writeFileSync(join(shut, "library.json"), JSON.stringify({ entries: [
    { id: "a", provider: "stock", sourceId: "77", media: "photo", kind: "hero", cutout: true },
    { id: "b", provider: "stock", sourceId: "78", media: "photo", kind: "hero" },
  ] }));
  const box = async (job, source, { fail, stopAfter, status = "done", ...more } = {}) => {
    const made = [], said = [], counts = { done: 0, refused: 0, outlier: 0, failed: 0 }, stop = new AbortController();
    const make = async () => async (e, out) => {
      made.push(`${e.kind}/${e.id}`);
      if (fail?.includes(e.id)) throw new Error("no luck");
      if (made.length === stopAfter) stop.abort();
      mkdirSync(join(out, e.kind), { recursive: true });
      for (const w of ["", "-800", "-1600", "-2400"]) writeFileSync(join(out, e.kind, `${e.id}${w}.webp`), `${e.id}${w}`);
      return { id: e.id, kind: e.kind, sha256: e.sha256, status, master: 2400, widths: [800, 1600, 2400], at: new Date().toISOString() };
    };
    const values = { source, device: "cpu", in: source === "checkout" ? open : shut, out: join(root, `out-${source}`), progress: join(root, `progress-${source}`), ...more };
    for (const dir of [values.out, values.progress]) mkdirSync(dir, { recursive: true });
    await work(job, values, stop.signal, counts, (line) => said.push(line), make);
    return { made, said, counts, journal: join(values.progress, job, "results.jsonl") };
  };
  // Another picture under the same id; gives the way back.
  const swap = async (id, color) => {
    const file = join(open, "images", "hero", `${id}.webp`), index = join(open, "index.json"), before = [readFileSync(file), readFileSync(index)];
    const bytes = await picture(color);
    writeFileSync(file, bytes);
    writeFileSync(index, JSON.stringify(JSON.parse(before[1]).map((x) => (x.id === id ? { ...x, sha256: sha(bytes) } : x))));
    return () => { writeFileSync(file, before[0]); writeFileSync(index, before[1]); };
  };
  return { root, open, box, swap };
}

test("a stopped run is continued: done pictures are skipped, failed and half-written ones come again", async (t) => {
  const { box } = await libraries(t);
  assert.deepEqual((await box("enlarge", "checkout", { stopAfter: 1 })).made, ["hero/one"]);
  const second = await box("enlarge", "checkout", { fail: ["two"] });
  assert.deepEqual([second.made, second.counts.failed], [["hero/two"], 1]);
  appendFileSync(second.journal, '{"id":"two","kind":"he');
  assert.deepEqual((await box("enlarge", "checkout")).made, ["hero/two"]);
  assert.deepEqual((await box("enlarge", "checkout")).made, []);
  const lines = readFileSync(second.journal, "utf8").trim().split("\n");
  assert.equal(lines.length, 3);
  const { files } = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(files), ["hero/one.webp", "hero/one-800.webp", "hero/one-1600.webp", "hero/one-2400.webp"]);
  assert.equal(files["hero/one-800.webp"], sha("one-800"));
});

for (const second of ["done", "refused"])
  test(`a source that is changed and put back is cut again, after a change that was ${second}`, async (t) => {
    const { box, swap } = await libraries(t);
    assert.deepEqual((await box("cutout", "checkout")).made, ["hero/two"]);
    const back = await swap("two", "yellow");
    assert.deepEqual((await box("cutout", "checkout", { status: second })).made, ["hero/two"]);
    assert.deepEqual((await box("cutout", "checkout")).made, []);
    back();
    assert.deepEqual((await box("cutout", "checkout")).made, ["hero/two"]);
    assert.deepEqual((await box("cutout", "checkout")).made, []);
  });

test("each job takes its own source's marked pictures, and a stage's unread file fails alone", async (t) => {
  const { box } = await libraries(t);
  assert.deepEqual((await box("cutout", "checkout")).made, ["hero/two"]);
  assert.deepEqual((await box("cutout", "stage")).made, ["stock/77"]);
  const shut = await box("enlarge", "stage");
  assert.deepEqual([shut.made, shut.counts.failed, shut.counts.done], [["stock/77"], 1, 1]);
});

test("a folder that holds one source's work refuses the other's", async (t) => {
  const { root, box } = await libraries(t);
  await box("cutout", "checkout");
  await assert.rejects(box("cutout", "stage", { out: join(root, "out-checkout") }), /holds a checkout's work/);
});

test("a picture that is not the one in the index is not worked on", async (t) => {
  const { open, box } = await libraries(t);
  writeFileSync(join(open, "images", "hero", "one.webp"), readFileSync(join(open, "images", "hero", "two.webp")));
  const run = await box("enlarge", "checkout");
  assert.deepEqual([run.made, run.counts.failed], [["hero/two"], 1]);
});

test("the start script keeps a stage out of Git checkouts and the folders apart", async (t) => {
  const root = folder(t), script = join(HERE, "..", "docker", "pictures", "run.sh");
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), '#!/bin/sh\nprintf "%s\\n" "$@"\n');
  chmodSync(join(bin, "docker"), 0o700);
  for (const dir of ["lib", "repo/.git", "repo/out"]) mkdirSync(join(root, dir), { recursive: true });
  const run = (...args) => new Promise((done) => execFile(script, args, { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }, (error, stdout, stderr) => done({ code: error?.code ?? 0, stdout, stderr })));
  const at = (name) => join(root, name);
  const good = await run("enlarge", "stage", at("lib"), at("out"), at("progress"), "--limit", "2");
  assert.equal(good.code, 0);
  const lines = good.stdout.split("\n");
  assert.ok(lines.includes(`${at("lib")}:/source:ro`) && lines.includes("--gpus") && lines.includes("none"));
  assert.ok(!(await run("check", "--device", "cpu")).stdout.includes("--gpus"));
  assert.match((await run("enlarge", "stage", at("lib"), at("repo/out"), at("progress"))).stderr, /inside a Git checkout/);
  assert.match((await run("enlarge", "checkout", at("lib"), at("lib/out"), at("progress"))).stderr, /may not hold each other/);
  assert.equal((await run("upload", "checkout")).code, 2);
  writeFileSync(join(bin, "docker"), '#!/bin/sh\necho "could not select device driver" >&2\nexit 125\n');
  const none = await run("check");
  assert.equal(none.code, 3);
  assert.match(none.stderr, /could not start the image with the NVIDIA card[^]*could not select device driver/);
});
