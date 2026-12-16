// Run through the machine's heavy-job wrapper, which waits for and holds the gate lock.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import sharp from "sharp";
import { current, enlarge, libraryEntries, needs, queue, readResults } from "./upscale.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const USE_BY_KIND = new Map([["hero", "hero"], ["filler", "filler"], ["item", "item"], ["sample", "item"]]);
const USES = new Set(USE_BY_KIND.values());
const inside = (root, path) => {
  const part = relative(root, path);
  return part === "" || (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`));
};

function privateRoot(path) {
  const root = realpathSync(path);
  for (let dir = root; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) throw new Error("The private library must be outside Git checkouts.");
    if (dir === dirname(dir)) return root;
  }
}

// Refuse links in private output paths, including a linked journal or provider directory.
function privatePath(root, ...parts) {
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error("A private library path is a symbolic link.");
  }
  return path;
}

// The private photos with a use or, for cut-outs, those marked `cutout: true`.
export async function privateEntries(root, signal, cutouts = false) {
  const index = JSON.parse(readFileSync(privatePath(root, "library.json"), "utf8"));
  if (!Array.isArray(index.entries) || (index.originals !== undefined && !Array.isArray(index.originals)))
    throw new Error("The private library needs an entries array and an optional originals array.");
  const selected = index.originals && new Set(index.originals);
  const pictures = [];
  const seen = new Set();
  for (const row of index.entries) {
    signal?.throwIfAborted();
    if (row.media !== "photo" || (selected && !selected.has(row.id))) continue;
    const { provider, sourceId } = row;
    if (typeof provider !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(provider)
      || typeof sourceId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(sourceId))
      throw new Error("A private photo has an invalid provider or source ID.");
    const key = `${provider}/${sourceId}`;
    if (seen.has(key)) throw new Error("The private library repeats an original.");
    seen.add(key);
    const use = USE_BY_KIND.get(row.kind);
    const uses = row.uses ?? (use ? [use] : []);
    if (!Array.isArray(uses) || uses.some((use) => !USES.has(use)))
      throw new Error("A private photo has invalid use marks.");
    if (cutouts ? row.cutout !== true : !uses.length) continue;
    const photo = { id: sourceId, kind: provider, uses, original: true, ...(cutouts && { cutout: true }) };
    try {
      photo.file = privatePath(root, provider, sourceId, "original");
      const data = readFileSync(photo.file);
      photo.sha256 = createHash("sha256").update(data).digest("hex");
      if (row.sha256 && row.sha256 !== photo.sha256) throw new Error("Original digest differs from the private index.");
      const { width, height } = await sharp(data).metadata();
      if (!width || !height) throw new Error("Original is missing its dimensions.");
      Object.assign(photo, { width, height });
    } catch (error) {
      photo.error = error;
    }
    pictures.push(photo);
  }
  return pictures;
}

function record(file, row) {
  appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
}

function plan(entries, out, paths, key) {
  const results = paths("results.jsonl");
  const errors = paths("results-errors.jsonl");
  if (key && [results, errors].some((file) => (lstatSync(file, { throwIfNoEntry: false })?.nlink ?? 0) > 1))
    throw new Error("A private journal has another hard link.");
  const eligible = entries.filter(needs);
  const todo = queue(eligible, current(readResults(results), key), key);
  const invalid = entries.filter((entry) => entry.error);
  return { out, results, errors, todo: [...invalid, ...todo], found: eligible.length + invalid.length };
}

async function run(values, signal, counts) {
  const root = privateRoot(values["private-root"]);
  const publicDir = join(realpathSync(values["public-root"] ?? ROOT), "images");
  const images = existsSync(publicDir) ? realpathSync(publicDir) : publicDir;
  if (inside(images, root) || inside(root, images)) throw new Error("The public and private image directories overlap.");
  const publicOut = join(images, "upscaled");
  if (existsSync(publicOut) && inside(root, realpathSync(publicOut)))
    throw new Error("Public results point into the private library.");
  const privateOut = privatePath(root, ".upscaled");
  privatePath(root, ".upscaled", ".work");
  const plans = [
    plan(await libraryEntries(images, true), publicOut, (name) => join(publicOut, name)),
    plan(await privateEntries(root, signal), privateOut, (name) => privatePath(root, ".upscaled", name),
      (entry) => `${entry.kind}/${entry.id}:${entry.sha256}`),
  ];
  counts.found = plans.reduce((sum, part) => sum + part.found, 0);
  if (values["dry-run"]) {
    counts.failed = plans.reduce((sum, part) => sum + part.todo.filter((entry) => entry.error || !existsSync(entry.file)).length, 0);
    return;
  }
  // Alternate libraries so a cap on a long public backlog still leaves room for private pictures.
  const limit = positive(values.limit, "--limit", Infinity);
  let attempted = 0;
  for (let i = 0; !signal.aborted && attempted < limit && plans.some((part) => i < part.todo.length); i++) {
    for (const part of plans) {
      const entry = part.todo[i];
      if (!entry || signal.aborted || attempted >= limit) continue;
      attempted++;
      mkdirSync(part.out, { recursive: true, mode: 0o700 });
      try {
        if (entry.error) throw entry.error;
        if (entry.original) privatePath(root, ".upscaled", entry.kind);
        else if (createHash("sha256").update(readFileSync(entry.file)).digest("hex") !== entry.sha256)
          throw new Error("Public source digest differs from the index.");
        const row = await enlarge(entry, part.out, { signal, gateHeld: true });
        record(part.results, row);
        if (row.status === "done") counts.enlarged++;
      } catch (error) {
        if (signal.aborted) break;
        // Errors remain retryable. Keep identifiers and paths in the corresponding local journal.
        counts.failed++;
        record(part.errors, { id: entry.id, kind: entry.kind, error: error.message, at: new Date().toISOString() });
      }
    }
  }
}

export function positive(value, name, fallback) {
  if (value === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`${name} needs a positive whole number.`);
  return Number(value);
}

async function main() {
  const { values } = parseArgs({ options: {
    "private-root": { type: "string" },
    "public-root": { type: "string" },
    "max-seconds": { type: "string" },
    limit: { type: "string" },
    "dry-run": { type: "boolean" },
    "gate-held": { type: "boolean" },
  } });
  if (!values["private-root"]) throw new Error("--private-root is required.");
  if (!values["dry-run"] && !values["gate-held"]) throw new Error("Run under the machine's heavy-job wrapper with --gate-held.");
  const seconds = positive(values["max-seconds"], "--max-seconds", 3600);
  if (seconds > 86400) throw new Error("--max-seconds must be at most 86400.");
  const shutdown = new AbortController();
  const cap = new Error("time cap reached");
  const timer = setTimeout(() => shutdown.abort(cap), seconds * 1000);
  const onSignal = () => shutdown.abort(new Error("interrupted"));
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(name, onSignal);
  const counts = { found: 0, enlarged: 0, failed: 0 };
  try {
    await run(values, shutdown.signal, counts);
    if (counts.failed) process.exitCode = 1;
  } catch (error) {
    if (!shutdown.signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
    for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.removeListener(name, onSignal);
    const { found, enlarged, failed } = counts;
    console.log(`found ${found} · enlarged ${enlarged} · skipped ${found - enlarged - failed} · failed ${failed}`);
    if (shutdown.signal.aborted) {
      console.log(shutdown.signal.reason.message);
      if (shutdown.signal.reason !== cap) process.exitCode = 130;
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch {
    // The operator's shared log carries counts only. Per-photo errors go to their local journal.
    console.error("Weekly enlargement could not start or complete. Check the arguments and local input and results directories.");
    process.exitCode = 1;
  }
}
