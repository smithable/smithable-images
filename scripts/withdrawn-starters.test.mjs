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

/** The files the versions have served each withdrawn picture as, by id: its own and its other widths. */
function withdrawnFiles(ids, versions) {
  const files = new Map(ids.map((id) => [id, new Set()]));
  for (const { entries } of versions)
    for (const e of entries) for (const { sha256 } of files.has(e.id) ? [e, ...(e.widths ?? [])] : []) files.get(e.id).add(sha256);
  return files;
}

/** The hashes on the engine's list: the keys of its WITHDRAWN alone, one a line, no comment. */
function listed(source) {
  const block = /^const WITHDRAWN\b[^=]*= \{$([\s\S]*?)^\};$/m.exec(source.replace(/\/\*[\s\S]*?\*\//g, ""))?.[1];
  assert.ok(block !== undefined, `the engine's ${FILE} has its WITHDRAWN list; if it moved, name the new place here`);
  return new Set([...block.matchAll(/^\s*["']?([0-9a-f]{64})["']?\s*:/gm)].map((m) => m[1]));
}

/** The lines the engine's list lacks, as they are written there. */
const missing = (files, list) =>
  [...files].flatMap(([id, hashes]) => [...hashes].filter((h) => !list.has(h)).map((h) => `  "${h}": "${id}",`));

/** The engine's list on its main; a busy or failing answer is asked for again. */
async function engineSource() {
  for (let tries = 1; ; tries++)
    try {
      const answer = await fetch(LIST, { signal: AbortSignal.timeout(20_000) });
      if (answer.ok || answer.status === 404) return { status: answer.status, text: await answer.text() };
      throw new Error(`${LIST} answered ${answer.status}`);
    } catch (error) {
      if (tries === 4) throw error;
      await new Promise((r) => setTimeout(r, 2000 * tries));
    }
}

const hash = (c) => c.repeat(64);

test("a withdrawn picture is known by every file it was served as, a present one is not asked for", () => {
  const versions = [
    { entries: [{ id: "gone", sha256: hash("a"), widths: [{ sha256: hash("b") }] }, { id: "kept", sha256: hash("c") }] },
    { entries: [{ id: "gone", sha256: hash("d") }] },
  ];
  const files = withdrawnFiles(["gone", "mistyped"], versions);
  assert.deepEqual([...files.get("gone")], [hash("a"), hash("b"), hash("d")]);
  assert.equal(files.get("mistyped").size, 0);
  // Only the list itself counts: not a comment in it, nor a hash elsewhere in the file.
  const list = listed(`const OTHER = {
  "${hash("d")}": "gone",
};
const WITHDRAWN: Record<string, string> = {
  ${hash("a")}: "gone",
  // "${hash("d")}": "gone",
  /*
  "${hash("d")}": "gone",
  */
  '${hash("b")}' : 'another name for the same file',
};
`);
  assert.deepEqual(missing(files, list), [`  "${hash("d")}": "gone",`]);
});

test("the engine's starters refuse every picture withdrawn here", async (t) => {
  const { withdrawn = [] } = parse(readFileSync(join(ROOT, "manifest.yml"), "utf8"));
  const versions = readdirSync(join(ROOT, "versions")).map((n) => JSON.parse(readFileSync(join(ROOT, "versions", n), "utf8")));
  const files = withdrawnFiles(withdrawn.map((w) => w.id), versions);
  const unknown = [...files].filter(([, hashes]) => hashes.size === 0).map(([id]) => id);
  assert.deepEqual(unknown, [], "every id under withdrawn: is in a version (a mistyped one is in none)");
  let source;
  try {
    source = await engineSource();
  } catch (error) {
    if (!process.env.CI) return t.skip(`the engine's list was not read: ${error.message}`);
    throw error;
  }
  assert.equal(source.status, 200, `${LIST} is there; if the engine moved its list, name the new place here`);
  const lines = missing(files, listed(source.text));
  assert.equal(lines.length, 0, `Add to WITHDRAWN in the engine's ${FILE}, merge that, then run this again:\n${lines.join("\n")}`);
});
