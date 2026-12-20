import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

function fixture(t, photo, kind = "sample") {
  const root = mkdtempSync(join(tmpdir(), "make-images-photo-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(fileURLToPath(new URL(".", import.meta.url)), join(root, "scripts"), { recursive: true });
  symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(root, "node_modules"), "dir");
  writeFileSync(join(root, "manifest.yml"), `styles:\n  - id: photos\n    kind: photograph\n    generated: false\n    words: {en: {name: Photos, line: Photos}}\nimages:\n  - id: picture\n    kind: ${kind}\n    style: photos\n    subject: picture\n    alt: Picture\n    tags: [picture]\n    photo: ${JSON.stringify(photo)}\n`);
  // The fake Commons API and picture never use the network; only a public-domain result passes.
  writeFileSync(join(root, "fake-fetch.mjs"), `import { readFileSync } from 'node:fs';
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.startsWith('https://commons.wikimedia.org/w/api.php?')) return new Response(JSON.stringify({query:{pages:{1:{imageinfo:[{descriptionurl:'https://commons.wikimedia.org/wiki/File:Test.jpg',url:'https://example.invalid/photo',width:2000,height:2000,extmetadata:{License:{value:'cc0'}}}]}}}}));
  if (u === 'https://example.invalid/photo') return new Response(readFileSync(${JSON.stringify(join(root, "source.png"))}));
  throw new Error('unexpected network request');
};`);
  const run = (...args) => spawnSync(process.execPath, ["--import", join(root, "fake-fetch.mjs"), join(root, "scripts/make-images.mjs"), ...args], { cwd: root, encoding: "utf8" });
  return { root, run };
}

test("Commons title validation is identical offline for dry runs and imports", async (t) => {
  for (const photo of ["File:Test.jpg", "https://commons.wikimedia.org/wiki/File:Test.jpg", "https://commons.wikimedia.org/wiki/File%3ATest.jpg"]) {
    const { root, run } = fixture(t, photo);
    await sharp({ create: { width: 30, height: 20, channels: 3, background: "#789" } }).png().toFile(join(root, "source.png"));
    assert.equal(run("--dry-run").status, 0, photo);
    const imported = run("--index");
    assert.equal(imported.status, 0, `${photo}: ${imported.stderr}`);
  }
  for (const photo of ["Test.jpg", "https://example.org/wiki/File:Test.jpg", "https://commons.wikimedia.org/wiki/Test.jpg", "File:%zz"]) {
    const { run } = fixture(t, photo);
    for (const mode of ["--dry-run", "--index"]) {
      const result = run(mode);
      assert.notEqual(result.status, 0, photo);
      assert.match(result.stderr, /photo must be a Commons File: title/);
      assert.doesNotMatch(result.stderr, /unexpected network request/);
    }
  }
});

test("titles with characters MediaWiki prohibits are refused offline, also when percent-encoded", async (t) => {
  // One dry run each: the check is the same entries map as the import's (the test above).
  for (const photo of ["File:A|B.jpg", "File:A<B.jpg", "File:A>B.jpg", "File:A[B].jpg", "File:A{B}.jpg", "File:A#B.jpg", "File:A?B.jpg", "https://commons.wikimedia.org/wiki/File:A%7CB.jpg", "https://commons.wikimedia.org/wiki/File:A%5BB%5D.jpg", "File:|A.jpg"]) {
    const { run } = fixture(t, photo);
    const result = run("--dry-run");
    assert.notEqual(result.status, 0, photo);
    assert.match(result.stderr, /photo must be a Commons File: title/, photo);
    assert.doesNotMatch(result.stderr, /unexpected network request/, photo);
  }
  // Ordinary punctuation in a real title is still fine.
  for (const photo of ["File:Cafe (interior), 2019 - 1.jpg", "File:A_B-C.d.jpg"]) {
    const { run } = fixture(t, photo);
    assert.equal(run("--dry-run").status, 0, photo);
  }
});

test("photo crops are 3:2 and bounded by the source and kind limit", async (t) => {
  for (const [width, height, kind, expected] of [
    [900, 488, "sample", [732, 488]], [1280, 765, "hero", [1146, 764]],
    [400, 900, "sample", [399, 266]], [2400, 1600, "sample", [900, 600]],
  ]) {
    const { root, run } = fixture(t, "File:Test.jpg", kind);
    await sharp({ create: { width, height, channels: 3, background: "#789" } }).png().toFile(join(root, "source.png"));
    const result = run("--index");
    assert.equal(result.status, 0, result.stderr);
    const meta = await sharp(join(root, "images", kind, "picture.webp")).metadata();
    assert.deepEqual([meta.width, meta.height], expected);
    assert.ok(meta.width <= width && meta.height <= height);
    assert.equal(JSON.parse(readFileSync(join(root, "credits.json"), "utf8")).picture.licence, "cc0");
  }
});
