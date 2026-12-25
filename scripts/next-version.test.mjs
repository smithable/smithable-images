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
  // Enlarged copies come without a word, but one that is there keeps its bytes.
  const copy = (sha256) => ({ ...index[0], upscaled: true, widths: [{ width: 2400, height: 1600, url: "u", sha256 }] });
  const wide = [copy("7"), ...index.slice(1)].map(asVersioned);
  assertKept(last, wide);
  assert.throws(() => assertKept(wide, last), /changes 1 \(a\)/);
  assert.throws(() => assertKept(wide, [copy("8"), ...index.slice(1)].map(asVersioned), ["a"]), /another picture to 1 \(a\)/);
  // One taken out of the manifest leaves on purpose.
  assertKept(last, last.slice(1), [], (id) => id === "a");
});

// A library of its own whose last version adds two pictures and an enlarged copy of an old one, a site
// that serves `live`, and an aws that answers for the same site and writes down what it is sent.
function library(t, live, { meanwhile } = {}) {
  const root = mkdtempSync(join(tmpdir(), "make-images-publish-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(fileURLToPath(new URL(".", import.meta.url)), join(root, "scripts"), { recursive: true });
  symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(root, "node_modules"), "dir");
  for (const d of ["versions", "images/hero", "images/upscaled/hero", "bin", "site/images/versions"]) mkdirSync(join(root, d), { recursive: true });
  const json = (file, value) => writeFileSync(join(root, file), JSON.stringify(value));
  const file = (path, text) => {
    writeFileSync(join(root, path), text);
    return createHash("sha256").update(text).digest("hex");
  };
  const [old, ...added] = ["old", "new", "newer"].map((id) => entry(id, file(`images/hero/${id}.webp`, `picture ${id}`)));
  rmSync(join(root, "images/hero/old.webp"));
  const wide = { ...old, upscaled: true, widths: [{ width: 2400, height: 1600, url: "https://docs.smithable.ai/images/hero/old-2400.webp", sha256: file("images/upscaled/hero/old-2400.webp", "enlarged") }] };
  const index = [wide, ...added];
  for (const [version, entries] of [["2026-01-01.1", [old]], ["2026-01-02.1", [old, added[0]]], ["2026-01-02.2", index]])
    json(`versions/${version}.json`, { version, styles: [], entries: entries.map(asVersioned) });
  json("latest.json", { version: "2026-01-02.2", index: "versions/2026-01-02.2.json" });
  json("index.json", index);
  json("uploaded.json", {});
  json("site/images/latest.json", { version: live, index: `versions/${live}.json` });
  json("site/images/index.json", live === "2026-01-02.2" ? index : [old]);
  if (existsSync(join(root, `versions/${live}.json`))) cpSync(join(root, `versions/${live}.json`), join(root, `site/images/versions/${live}.json`));
  writeFileSync(join(root, "manifest.yml"), `images:\n${index.map((p) => `  - {id: ${p.id}, kind: hero, from: ${p.id}.png, alt: ${p.id}, tags: [hero]}\n`).join("")}`);
  writeFileSync(join(root, "fetch.mjs"), `import { readFileSync } from "node:fs";
globalThis.fetch = async (url) => new Response(readFileSync(${JSON.stringify(join(root, "site"))} + new URL(url).pathname));`);
  // Reading (s3 cp … -, head-object) answers from the site and is not written down; all else is, and
  // does nothing, but a pointer put with another mark than the site's is refused.
  writeFileSync(join(root, "bin/aws"), `#!/bin/sh
for last; do :; done
if [ "$1 $2 $last" = "s3 cp -" ]; then cat "${root}/site/\${3#s3://a-bucket/}"; exit; fi
case "$*" in *images/index.json*) file=index.json;; *) file=latest.json;; esac
mark=$(cksum < "${root}/site/images/$file" | tr -d ' ')
if [ "$2" = head-object ]; then echo "$mark"; exit; fi
case "$*" in *--if-match*) case "$*" in *"--if-match $mark "*) ;; *) echo PreconditionFailed >&2; exit 1;; esac;; esac
echo "$@" >> "${root}/sent.txt"
${meanwhile ? `echo '{"version":"${meanwhile}"}' > "${root}/site/images/latest.json"` : ""}
`);
  chmodSync(join(root, "bin/aws"), 0o755);
  const run = (...args) =>
    spawnSync(process.execPath, ["--import", join(root, "fetch.mjs"), join(root, "scripts/make-images.mjs"), "--publish", ...args], {
      cwd: root,
      encoding: "utf8",
      env: { PATH: `${join(root, "bin")}${delimiter}${process.env.PATH}`, HOME: root, SMITHABLE_DOCS_BUCKET: "a-bucket" },
    });
  const sent = () =>
    existsSync(join(root, "sent.txt")) ? readFileSync(join(root, "sent.txt"), "utf8").trim().split("\n").map((l) => ({ line: l, key: l.match(/images\/\S+/)[0].replace(/[0-9a-f]{64}/, "<hash>") })) : [];
  return { root, run, sent };
}

test("--publish sends what the site lacks, also when versions were skipped, and moves the pointer after them", (t) => {
  const { run, sent } = library(t, "2026-01-01.1");
  const dry = run("--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /1 of its 1 entries kept, 2 added, 0 withdrawn/);
  assert.deepEqual(sent(), []);
  const real = run();
  assert.equal(real.status, 0, real.stderr);
  assert.deepEqual(sent().map((s) => s.key), [
    "images/hero/old-2400.webp",
    "images/hero/new.webp",
    "images/hero/newer.webp",
    "images/files/<hash>.webp",
    "images/files/<hash>.webp",
    "images/files/<hash>.webp",
    "images/versions/2026-01-02.2.json",
    "images/latest.json",
    "images/index.json",
  ]);
  for (const { line } of sent().slice(0, 7)) assert.match(line, /--if-none-match \*/);
});

test("--publish sends nothing without the very files, or to a site this checkout does not know", (t) => {
  for (const [path, live, said, text = "something else"] of [
    ["images/upscaled/hero/old-2400.webp", "2026-01-01.1", /Nothing sent: 1 files .*old-2400\.webp/],
    ["site/images/versions/2026-01-01.1.json", "2026-01-01.1", /is not what the site serves under that name/],
    ["site/images/versions/2026-01-02.2.json", "2026-01-02.2", /is not what the site serves under that name/],
    ["site/images/latest.json", "2026-01-01.1", /names versions\/other\.json: put that right first/, '{"version":"2026-01-01.1","index":"versions/other.json"}'],
    [undefined, "2026-01-03.1", /the site serves 2026-01-03\.1, which this checkout does not have/],
  ]) {
    const { root, run, sent } = library(t, live);
    if (path) writeFileSync(join(root, path), text);
    const result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, said);
    assert.deepEqual(sent(), []);
  }
  assert.match(library(t, "2026-01-02.2").run().stdout, /nothing to send/);
});

test("--publish never moves the pointer of someone who published meanwhile", (t) => {
  const { run, sent } = library(t, "2026-01-01.1", { meanwhile: "2026-01-04.1" });
  assert.match(run().stderr, /latest\.json is left as it is \(PreconditionFailed\)/);
  assert.ok(!sent().some((s) => /latest|index\.json/.test(s.key)));
});

test("--publish puts an index right that an interrupted run left behind", (t) => {
  const { root, run, sent } = library(t, "2026-01-02.2");
  writeFileSync(join(root, "site/images/index.json"), "[]");
  assert.match(run("--dry-run").stdout, /another images\/index\.json/);
  assert.deepEqual(sent(), []);
  const real = run();
  assert.equal(real.status, 0, real.stderr);
  assert.deepEqual(sent().map((s) => s.key), ["images/index.json"]);
});
