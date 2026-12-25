import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { asVersioned, assertKept, newPictures, nextEntries } from "./next-version.mjs";

const entry = (id, sha256, alt = id) => ({ id, kind: "hero", url: `https://docs.smithable.ai/images/hero/${id}.webp`, alt, sha256 });
const index = [entry("a", "1"), entry("b", "2"), entry("c", "3")];
const last = index.map(asVersioned);

test("the named entries are added or changed, and every other stays as it was published", () => {
  const now = [index[0], entry("b", "2", "said better"), entry("bb", "4"), index[2]];
  const next = nextEntries(last, now, ["bb", "b"]);
  assert.deepEqual(next.map((e) => e.id), ["a", "b", "bb", "c"]);
  assert.equal(next[0], last[0]);
  assert.equal(next[1].alt, "said better");
  assert.equal(next[2].url, "https://docs.smithable.ai/images/files/4.webp");
  assert.deepEqual(newPictures(last, next).map((e) => e.id), ["bb"]);
});

test("a change nobody named, an entry lost and another picture under a published id are refused", () => {
  const changed = [index[0], entry("b", "2", "said better"), index[2]];
  assert.throws(() => nextEntries(last, [...changed, entry("d", "4")], ["d"]), /also differs .* in b:/);
  assert.throws(() => nextEntries(last, index.slice(1), ["b"]), /entries it lacks/);
  assert.throws(() => nextEntries(last, index, ["x"]), /x is not in index\.json/);
  assert.throws(() => assertKept(last, changed.map(asVersioned)), /changes 1 \(b\) without naming/);
  assert.throws(() => assertKept(last, last.slice(1)), /loses 1 \(a\)/);
  assert.throws(() => assertKept(last, [entry("a", "9"), ...index.slice(1)].map(asVersioned), ["a"]), /another picture to 1 \(a\)/);
  // One taken out of the manifest leaves on purpose.
  assertKept(last, last.slice(1), [], (id) => id === "a");
});

// A library of its own, a site that serves `live`, and an aws that only writes down what it is asked.
function library(t, live) {
  const root = mkdtempSync(join(tmpdir(), "make-images-publish-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(fileURLToPath(new URL(".", import.meta.url)), join(root, "scripts"), { recursive: true });
  symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(root, "node_modules"), "dir");
  for (const d of ["versions", "images/hero", "bin"]) mkdirSync(join(root, d), { recursive: true });
  const json = (file, value) => writeFileSync(join(root, file), JSON.stringify(value));
  const pictures = ["old", "new", "newer"].map((id) => {
    const bytes = Buffer.from(`picture ${id}`);
    if (id !== "old") writeFileSync(join(root, `images/hero/${id}.webp`), bytes);
    return entry(id, createHash("sha256").update(bytes).digest("hex"));
  });
  const versions = [["2026-01-01.1", 1], ["2026-01-02.1", 2], ["2026-01-02.2", 3]];
  for (const [version, n] of versions) json(`versions/${version}.json`, { version, styles: [], entries: pictures.slice(0, n).map(asVersioned) });
  json("latest.json", { version: "2026-01-02.2" });
  json("index.json", pictures);
  json("uploaded.json", {});
  writeFileSync(join(root, "manifest.yml"), `images:\n${pictures.map((p) => `  - {id: ${p.id}, kind: hero, from: ${p.id}.png, alt: ${p.id}, tags: [hero]}\n`).join("")}`);
  writeFileSync(join(root, "fetch.mjs"), `globalThis.fetch = async () => new Response(JSON.stringify({ version: ${JSON.stringify(live)} }));`);
  writeFileSync(join(root, "bin/aws"), `#!/bin/sh\necho "$@" >> "${join(root, "sent.txt")}"\n`);
  chmodSync(join(root, "bin/aws"), 0o755);
  const run = (...args) =>
    spawnSync(process.execPath, ["--import", join(root, "fetch.mjs"), join(root, "scripts/make-images.mjs"), "--publish", ...args], {
      cwd: root,
      encoding: "utf8",
      env: { PATH: `${join(root, "bin")}${delimiter}${process.env.PATH}`, HOME: root, SMITHABLE_DOCS_BUCKET: "a-bucket" },
    });
  const sent = () => (existsSync(join(root, "sent.txt")) ? readFileSync(join(root, "sent.txt"), "utf8").trim().split("\n") : []);
  return { root, run, sent };
}

test("--publish sends what the site lacks, also when versions were skipped, and latest.json last", (t) => {
  const { run, sent } = library(t, "2026-01-01.1");
  const dry = run("--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /1 of its 1 entries kept, 2 added, 0 withdrawn/);
  assert.deepEqual(sent(), []);
  const real = run();
  assert.equal(real.status, 0, real.stderr);
  const keys = sent().map((l) => l.match(/images\/\S+/)[0]);
  assert.deepEqual(keys.map((k) => k.replace(/[0-9a-f]{64}/, "<hash>")), [
    "images/hero/new.webp",
    "images/hero/newer.webp",
    "images/files/<hash>.webp",
    "images/files/<hash>.webp",
    "images/versions/2026-01-02.2.json",
    "images/index.json",
    "images/latest.json",
  ]);
  for (const line of sent().slice(0, 5)) assert.match(line, /--if-none-match \*/);
});

test("--publish sends nothing without the very files, or to a site this checkout does not know", (t) => {
  const { root, run, sent } = library(t, "2026-01-01.1");
  writeFileSync(join(root, "images/hero/new.webp"), "another picture");
  const other = run();
  assert.notEqual(other.status, 0);
  assert.match(other.stderr, /Nothing sent: 1 files .*images\/hero\/new\.webp/);
  assert.deepEqual(sent(), []);
  const ahead = library(t, "2026-01-03.1");
  assert.match(ahead.run().stderr, /the site serves 2026-01-03\.1, which this checkout does not have/);
  assert.deepEqual(ahead.sent(), []);
  assert.match(library(t, "2026-01-02.2").run().stdout, /nothing to send/);
});
