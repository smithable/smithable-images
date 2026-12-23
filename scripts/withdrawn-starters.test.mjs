import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

// Smithable's starters are made with pictures of this library inside them, so a withdrawn one would
// still go into new apps. The engine refuses the pictures on its own list, by SHA-256; this keeps
// that list whole: a withdrawal here waits until the engine's main knows the picture's files.
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FILE = "packages/cli/src/starter-pictures.test.ts";
const LIST = `https://raw.githubusercontent.com/smithable/smithable/main/${FILE}`;

/** Every file the versions have served a withdrawn picture as, by hash: its own and its other widths. */
function withdrawnFiles(ids, versions) {
  const gone = new Set(ids);
  const files = new Map();
  for (const { entries } of versions)
    for (const e of entries)
      if (gone.has(e.id)) for (const { sha256 } of [e, ...(e.widths ?? [])]) files.set(sha256, e.id);
  return files;
}

/** The lines the engine's list lacks, as they are written there. */
const missing = (files, list) =>
  [...files].filter(([hash, id]) => !list.includes(`${hash}": "${id}"`) && !list.includes(`${hash}: "${id}"`)).map(([hash, id]) => `  "${hash}": "${id}",`);

test("a withdrawn picture is known by every file it was served as, a present one is not asked for", () => {
  const versions = [
    { entries: [{ id: "gone", sha256: "a1", widths: [{ sha256: "a2" }] }, { id: "kept", sha256: "b1" }] },
    { entries: [{ id: "gone", sha256: "a3" }] },
  ];
  const files = withdrawnFiles(["gone", "never-published"], versions);
  assert.deepEqual([...files], [["a1", "gone"], ["a2", "gone"], ["a3", "gone"]]);
  assert.deepEqual(missing(files, `  a1: "gone",\n  "a2": "gone",\n`), [`  "a3": "gone",`]);
  // The hash alone, under another picture's name, is not enough.
  assert.deepEqual(missing(new Map([["a1", "gone"]]), `  a1: "other",`), [`  "a1": "gone",`]);
});

test("the engine's starters refuse every picture withdrawn here", async (t) => {
  const { withdrawn = [] } = parse(readFileSync(join(ROOT, "manifest.yml"), "utf8"));
  const versions = readdirSync(join(ROOT, "versions")).map((n) => JSON.parse(readFileSync(join(ROOT, "versions", n), "utf8")));
  const files = withdrawnFiles(withdrawn.map((w) => w.id), versions);
  assert.ok(files.size > 0, "the versions name the files of the pictures withdrawn so far");
  let answer;
  for (let tries = 1; !answer; tries++)
    try {
      answer = await fetch(LIST, { signal: AbortSignal.timeout(20_000) });
    } catch (error) {
      if (tries < 3) continue;
      if (!process.env.CI) return t.skip(`no network: ${error.message}`);
      throw error;
    }
  assert.equal(answer.status, 200, `${LIST} answers; if the engine moved its list, name the new place here`);
  const lines = missing(files, await answer.text());
  assert.equal(lines.length, 0, `Add to WITHDRAWN in the engine's ${FILE}, merge that, then run this again:\n${lines.join("\n")}`);
});
