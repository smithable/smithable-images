import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import sharp from "sharp";

const exec = promisify(execFile);
const source = dirname(fileURLToPath(import.meta.url));
const sha = (data) => createHash("sha256").update(data).digest("hex");

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "upscale-weekly-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const publicRoot = join(root, "public");
  const privateRoot = join(root, "private");
  const scripts = join(publicRoot, "scripts");
  const engine = join(root, "fake-engine.mjs");
  const realSharp = import.meta.resolve("sharp");
  await writeFile(engine, `#!${process.execPath}
import sharp from ${JSON.stringify(realSharp)};
const arg = (flag) => process.argv[process.argv.indexOf(flag) + 1];
if (process.env.FAKE_ENGINE_WAIT) await new Promise((resolve) => setTimeout(resolve, 60000));
const { width } = await sharp(arg("-i")).metadata();
await sharp(arg("-i")).resize(width * 4).png().toFile(arg("-o"));
`);
  await chmod(engine, 0o700);
  await mkdir(scripts, { recursive: true });
  for (const name of ["upscale-weekly.mjs", "upscale.mjs", "image-provenance.mjs"])
    await copyFile(join(source, name), join(scripts, name));
  const hero = join(publicRoot, "images", "hero");
  await mkdir(hero, { recursive: true });
  const image = await sharp({ create: { width: 410, height: 200, channels: 3, background: "blue" } }).webp().toBuffer();
  await writeFile(join(hero, "public-photo.webp"), image);
  await writeFile(join(publicRoot, "index.json"), JSON.stringify([
    { id: "public-photo", kind: "hero", width: 410, height: 200, sha256: sha(image) },
  ]));
  await writeFile(join(publicRoot, "manifest.yml"), "images: []\n");
  const originalDir = join(privateRoot, "stock", "private-photo");
  await mkdir(originalDir, { recursive: true });
  await writeFile(join(originalDir, "original"), image);
  await writeFile(join(privateRoot, "library.json"), JSON.stringify({
    originals: ["selected", "video"],
    entries: [
      { id: "selected", provider: "stock", sourceId: "private-photo", kind: "filler", media: "photo" },
      { id: "video", provider: "stock", sourceId: "video", kind: "hero", media: "video" },
      { id: "elsewhere", provider: "stock", sourceId: "not-staged", kind: "hero", media: "photo" },
    ],
  }));
  const run = (args = [], env = {}) => exec(process.execPath, [
    join(scripts, "upscale-weekly.mjs"), "--private-root", privateRoot, "--gate-held", ...args,
  ], { env: { ...process.env, UPSCALE_ENGINE: "cpu", UPSCALE_CPU_BIN: engine, ...env } });
  await symlink(join(source, "..", "node_modules"), join(publicRoot, "node_modules"), "dir");
  return { run, privateRoot, publicRoot, original: join(originalDir, "original") };
}

test("weekly queue plans both libraries and resumes in separate journals", async (t) => {
  const { run, publicRoot, privateRoot } = await fixture(t);
  const publicOut = join(publicRoot, "images", "upscaled");
  const privateOut = join(privateRoot, ".upscaled");
  const plan = await run(["--dry-run"]);
  assert.match(plan.stdout, /found 2 · enlarged 0 · skipped 2 · failed 0/);
  await assert.rejects(readFile(join(privateOut, "results.jsonl")), { code: "ENOENT" });
  assert.match((await run(["--limit", "1"])).stdout, /found 2 · enlarged 1 · skipped 1 · failed 0/);
  assert.match((await run()).stdout, /found 2 · enlarged 1 · skipped 1 · failed 0/);
  assert.match((await run()).stdout, /found 2 · enlarged 0 · skipped 2 · failed 0/);
  const publicRows = await readFile(join(publicOut, "results.jsonl"), "utf8");
  const privateRows = await readFile(join(privateOut, "results.jsonl"), "utf8");
  assert.equal(JSON.parse(publicRows).id, "public-photo");
  assert.equal(JSON.parse(privateRows).id, "private-photo");
  assert.deepEqual(JSON.parse(privateRows).widths, [800, 1200, 1600]);
  assert.equal((await sharp(join(privateOut, "stock", "private-photo-1600.webp")).metadata()).width, 1600);
});

test("the cap ends an active scaler and leaves its picture eligible", async (t) => {
  const { run, publicRoot } = await fixture(t);
  const result = await run(["--max-seconds", "1"], { FAKE_ENGINE_WAIT: "1" });
  assert.match(result.stdout, /found 2 · enlarged 0 · skipped 2 · failed 0/);
  assert.match(result.stdout, /time cap reached/);
  await assert.rejects(readFile(join(publicRoot, "images", "upscaled", "results.jsonl")), { code: "ENOENT" });
  assert.match((await run()).stdout, /found 2 · enlarged 2 · skipped 0 · failed 0/);
});

test("unreadable private sources are retryable and the shared output contains only counts", async (t) => {
  const { run, privateRoot, original } = await fixture(t);
  await rm(original);
  await assert.rejects(run(), (e) => {
    assert.equal(e.code, 1);
    assert.match(e.stdout, /found 2 · enlarged 1 · skipped 0 · failed 1/);
    assert.doesNotMatch(e.stdout + e.stderr, /private-photo/);
    return true;
  });
  const log = await readFile(join(privateRoot, ".upscaled", "results-errors.jsonl"), "utf8");
  assert.equal(JSON.parse(log).id, "private-photo");
});

test("the private results directory may not link into the public tree", async (t) => {
  const { run, privateRoot, publicRoot } = await fixture(t);
  await symlink(relative(privateRoot, publicRoot), join(privateRoot, ".upscaled"), "dir");
  await assert.rejects(run(), { code: 1 });
  await assert.rejects(readFile(join(publicRoot, "results.jsonl")), { code: "ENOENT" });
});
