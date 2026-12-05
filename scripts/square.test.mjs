// A square sample (`shape: square`, a record's small picture) is asked for and priced as a square,
// stored at 640 px a side, and refused where it makes no sense.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const entry = (id, extra) => `  - id: ${id}
    kind: sample
    style: lifelike
    subject: ${id}
    alt: A ${id}
    tags: [sample, ${id}]
    ${extra}
`;

function library(t, entries) {
  const root = mkdtempSync(join(tmpdir(), "smithable-square-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(fileURLToPath(new URL(".", import.meta.url)), join(root, "scripts"), { recursive: true });
  symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(root, "node_modules"), "dir");
  writeFileSync(join(root, "manifest.yml"), `defaults:
  quality: medium
  models: {sample: gpt-image-2}
styles:
  - id: lifelike
    kind: ai-realistic
    generated: true
    words: {en: {name: Lifelike, line: Made to look like photographs}}
images:
${entries}`);
  const run = (...options) => spawnSync(process.execPath, [join(root, "scripts/make-images.mjs"), ...options], { cwd: root, encoding: "utf8" });
  return { root, run };
}

test("a square sample is priced as a square and a plain one as 3:2", (t) => {
  const { run } = library(t, entry("dog", "shape: square\n    prompt: A dog") + entry("barn", "prompt: A barn"));
  const r = run("--dry-run");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 × gpt-image-2 medium 1024x1024: \$0\.05\b/);
  assert.match(r.stdout, /1 × gpt-image-2 medium 1536x1024: \$0\.04\b/);
});

test("an entry that names a retired model is reported, not priced", (t) => {
  const { run } = library(t, entry("dog", "prompt: A dog") + entry("barn", "model: gpt-image-1.5\n    prompt: A barn"));
  const r = run("--dry-run");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 entries name a retired model or none \(barn: gpt-image-1\.5\)/);
  assert.match(r.stdout, /1 × gpt-image-2 medium 1536x1024/);
  assert.doesNotMatch(r.stdout, /× gpt-image-1\.5\b/);
});

test("a square sample is cut and stored at 640 px a side, indexed as square and generated", async (t) => {
  const { root, run } = library(t, entry("dog", "shape: square\n    model: gpt-image-2\n    from: dog.png"));
  await sharp({ create: { width: 1200, height: 800, channels: 3, background: "#876" } }).png().toFile(join(root, "dog.png"));
  const r = run("--index");
  assert.equal(r.status, 0, r.stderr);
  const [e] = JSON.parse(readFileSync(join(root, "index.json"), "utf8"));
  assert.deepEqual([e.width, e.height, e.orientation, e.generated], [640, 640, "square", true]);
});

test("shape is refused on a hero, on a photograph, on a marked sample and as another word", (t) => {
  for (const [kind, extra] of [
    ["hero", "shape: square\n    prompt: A dog"],
    ["sample", "shape: square\n    pixabay: 1"],
    ["sample", "shape: square\n    uses: [filler]\n    prompt: A dog"],
    ["sample", "shape: round\n    prompt: A dog"],
  ]) {
    const { run } = library(t, entry("dog", extra).replace("kind: sample", `kind: ${kind}`));
    const r = run("--dry-run");
    assert.notEqual(r.status, 0, extra);
    assert.match(r.stderr, /dog: shape is square|made by an image model, not photographed/, extra);
  }
});
