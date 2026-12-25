#!/usr/bin/env node
// Builds the image library from manifest.yml: generates missing pictures with OpenAI's image API
// (or copies them from a file, or fetches a real photograph from Wikimedia Commons), writes images/<kind>/<id>.webp and regenerates index.json. The
// pictures are not in Git: they are served from the docs site's bucket (--upload) and attached to
// releases as a tarball (--tar); index.json names each by its URL.
//
//   node scripts/make-images.mjs --dry-run [--only <id|kind>]   prompts and the estimated cost, nothing sent
//   node scripts/make-images.mjs [--only <id|kind|tag>]          copies `from:`, fetches `photo:`, generates the rest directly
//   node scripts/make-images.mjs --batch submit|status|fetch     the Batch API (half price, within 24 h)
//   node scripts/make-images.mjs --sheet [--only <kind> --out <dir>]  a contact sheet per kind, in sheets/ (and <dir>)
//   node scripts/make-images.mjs --upload                        images/ to the docs bucket (SMITHABLE_DOCS_BUCKET)
//   node scripts/make-images.mjs --tar                           images-<date>.tar, for a release asset
//   node scripts/make-images.mjs --index                         copies `from:`, fetches `photo:` and writes index.json; no model
//   node scripts/make-images.mjs --backfill-provenance [--only <id|kind|tag>]  stamps local generated files without re-encoding
//   node scripts/make-images.mjs --check-provenance [--only <id|kind|tag>] [--complete]  checks local generated files, read-only; --complete also names every selected generated entry whose file is missing
//   node scripts/make-images.mjs --version                       writes versions/<id>.json when the library changed (--upload does it too)
//   node scripts/make-images.mjs --add <id,id>                   the next version from the last: these entries added or changed, every other as it is
//   node scripts/make-images.mjs --publish [--dry-run]           the last version to the docs bucket: the pictures the site lacks, the version, index.json, latest.json
//
// The key is read from OPENAI_API_KEY or ~/.config/smithable/openai.env and never printed.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { parseArgs } from "node:util";
import sharp from "sharp";
import { parse } from "yaml";
import { commonsFile, UA, validCommonsPhoto } from "./commons.mjs";
import { assertGeneratedWebp, backfillGeneratedWebp, encodedPicture } from "./image-provenance.mjs";
import { CUTOFF, LICENCE_CHANGE, refusal, THRESHOLD_ID, uploadDate, wayback } from "./pixabay.mjs";
import { isPhotoId, pageOf, readPhotoPage } from "./wordpress.mjs";
import { asVersioned, assertKept, filesOf, newPictures, nextEntries } from "./next-version.mjs";
import { NEVER_PUBLISHED, planUpload } from "./upload-plan.mjs";
import { wideSheet } from "./wide-sheet.mjs";
import { current, readResults, widthsFor } from "./upscale.mjs";

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "..");
const IMAGES_URL = "https://docs.smithable.ai/images";
const API = process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1"; // a stand-in server for tests

const { values: args } = parseArgs({
  options: {
    "dry-run": { type: "boolean" },
    only: { type: "string" },
    batch: { type: "string" },
    sheet: { type: "boolean" },
    upload: { type: "boolean" },
    tar: { type: "boolean" },
    index: { type: "boolean" },
    version: { type: "boolean" },
    add: { type: "string" },
    publish: { type: "boolean" },
    "check-provenance": { type: "boolean" },
    complete: { type: "boolean" },
    "backfill-provenance": { type: "boolean" },
    out: { type: "string", default: "/mnt/c/Users/johan/Pictures/claude/images" },
    concurrency: { type: "string", default: "4" },
  },
});

// What each kind is generated at and stored as.
const KINDS = {
  hero: { size: "1536x1024", long: 1600, quality: 80 },
  sample: { size: "1536x1024", long: 900, quality: 80 }, // 3:2, as cards show them
  logo: { size: "1024x1024", long: 512, quality: 90, transparent: true },
  icon: { size: "1024x1024", long: 256, quality: 90, transparent: true },
};

// The side a square sample is stored at (`shape: square`, a record's picture: small beside a hero).
const SQUARE_LONG = 640;

// USD per picture, from OpenAI's pricing page (checked 2026-10-02, gpt-image-2 low
// at 1024 square measured from the API's token counts 2026-12-05); check again before a big run.
const PRICE = {
  "gpt-image-2": { low: [0.0068, 0.005], medium: [0.053, 0.041], high: [0.211, 0.165] },
};
const BATCH_MODELS = new Set(["gpt-image-2"]);
// Models OpenAI has shut down (checked 2026-12-05). Older entries keep naming them, as the record
// of what made their picture; making one again takes a current model on the entry.
const RETIRED = new Set(["gpt-image-1", "gpt-image-1-mini", "gpt-image-1.5"]);

const manifest = parse(readFileSync(join(ROOT, "manifest.yml"), "utf8"));
const defaults = manifest.defaults ?? {};
// The styles a picture can be in, with their words per language (Studio shows them).
const styles = manifest.styles ?? [];
for (const st of styles) {
  if (!st.id || typeof st.generated !== "boolean" || !st.words?.en)
    throw new Error(`styles: ${st.id ?? "an entry"} needs id, generated and words.en`);
  if (st.drawn !== undefined && typeof st.drawn !== "boolean") throw new Error(`styles: ${st.id}: drawn is true or false`);
  const expectedKind = !st.generated ? "photograph" : st.drawn ? "ai-drawn" : "ai-realistic";
  if (st.kind !== expectedKind) throw new Error(`styles: ${st.id}: expected kind ${expectedKind}`);
  if (st.washHue !== undefined && (!st.drawn || !st.generated || !Number.isFinite(st.washHue) || st.washHue < 0 || st.washHue >= 360))
    throw new Error(`styles: ${st.id}: washHue must be a hue from 0 up to 360 on a generated drawn style`);
  // Each language's words are exactly a name and a line, both text: an unquoted comma in YAML's
  // flow style splits a line into a key of its own.
  for (const [lang, w] of Object.entries(st.words)) {
    const keys = Object.keys(w ?? {}).sort().join(",");
    if (keys !== "line,name" || typeof w.name !== "string" || typeof w.line !== "string" || !w.name || !w.line)
      throw new Error(`styles: ${st.id}: words.${lang} must be exactly { name, line }, both text (has ${keys || "nothing"})`);
  }
}
// Pictures taken out of the library (README, "Withdrawn"): gone from the index and every new version,
// but their served files stay where apps already made may fetch them, so --upload never deletes them.
const withdrawn = new Map((manifest.withdrawn ?? []).map((w) => [w.id, w]));
for (const w of manifest.withdrawn ?? []) {
  if (typeof w.id !== "string" || typeof w.reason !== "string" || !w.reason) throw new Error(`withdrawn: each needs an id and a reason`);
  if (manifest.images.some((e) => e.id === w.id)) throw new Error(`withdrawn: ${w.id} is still among the images`);
}

const entries = manifest.images.map((e) => {
  if (!KINDS[e.kind]) throw new Error(`${e.id}: unknown kind ${e.kind}`);
  if ([e.prompt, e.from, e.photo, e.pixabay, e.wordpress].filter(Boolean).length !== 1) throw new Error(`${e.id}: give one of prompt, from, photo, pixabay or wordpress`);
  if (e.photo !== undefined && !validCommonsPhoto(e.photo)) throw new Error(`${e.id}: photo must be a Commons File: title or https://commons.wikimedia.org/wiki/File: page URL`);
  if (e.wordpress !== undefined && !isPhotoId(e.wordpress)) throw new Error(`${e.id}: wordpress is the photo's id, the ten hex digits in its page address`);
  if (e.pixabay !== undefined && !(Number.isInteger(e.pixabay) && e.pixabay > 0)) throw new Error(`${e.id}: pixabay is the picture's id, a number`);
  if (photographed(e) && KINDS[e.kind].transparent) throw new Error(`${e.id}: a photo is a hero or a sample, not a ${e.kind}`);
  if (e["photo-position"] !== undefined && (!photographed(e) || e["photo-position"] !== "centre"))
    throw new Error(`${e.id}: photo-position can be centre on a real photograph`);
  if (!e.alt || !e.tags?.length) throw new Error(`${e.id}: alt and tags are required`);
  if (e["prompt-style"] && !defaults.style?.[e["prompt-style"]]) throw new Error(`${e.id}: no prompt style ${e["prompt-style"]} in defaults`);
  // A picture's style (Photographs, Lifelike …) and its subject: a style dresses an app by
  // matching subjects, so heroes and samples made by a model or photographed name both.
  if (e.style) {
    const style = styles.find((x) => x.id === e.style);
    if (!style) throw new Error(`${e.id}: no style ${e.style} in styles`);
    // A copied file has a style only when an image model made it elsewhere (it names the model).
    if (e.from && !e.model) throw new Error(`${e.id}: a picture made by hand has no style; a copied one made by a model names its model`);
    // A style made by an image model holds only such pictures; a photographic one may hold a
    // generated filler where no photograph was found, which keeps its own generated flag.
    if (style.generated && photographed(e)) throw new Error(`${e.id}: style ${e.style} is made by an image model, not photographed`);
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(e.subject ?? "")) throw new Error(`${e.id}: a picture with a style names its subject (lower case and hyphens)`);
  } else if (e.subject) throw new Error(`${e.id}: a subject without a style`);
  if (!e.style && !e.from && (e.kind === "hero" || e.kind === "sample")) throw new Error(`${e.id}: give its style and subject`);
  // What else a sample may serve as besides an item's picture (T1040): a hero under a title, a filler beside text.
  if (e.uses !== undefined && (e.kind !== "sample" || !Array.isArray(e.uses) || !e.uses.length || e.uses.some((u) => !["hero", "filler"].includes(u))))
    throw new Error(`${e.id}: uses is a list of hero and filler, on a sample`);
  // A hero whose left side is quiet, judged by a person: a headline may stand there on the page's own paper (T5638).
  if (e.quiet !== undefined && (e.kind !== "hero" || e.quiet !== "left")) throw new Error(`${e.id}: quiet is left, on a hero`);
  // A drawing set at the right of a wider sheet of its own paper (wide-sheet.mjs), `wide` pixels across.
  if (e.wide !== undefined && !(Number.isInteger(e.wide) && e.wide > 0 && e.from && e.kind === "hero")) throw new Error(`${e.id}: wide is a width in pixels, on a hero with a from`);
  // A small square picture for a record's card and page (T2342): made by an image model from a prompt.
  if (e.shape !== undefined && (e.shape !== "square" || e.kind !== "sample" || !(e.prompt || (e.from && e.model)) || e.uses))
    throw new Error(`${e.id}: shape is square, on a sample made from a prompt or copied with its model, with no uses`);
  return {
    ...e,
    model: e.model ?? defaults.models?.[e.kind],
    quality: e.quality ?? defaults.quality ?? "medium",
    file: join(ROOT, "images", e.kind, `${e.id}.webp`),
  };
});
const ids = new Set();
const subjects = new Set();
for (const e of entries) {
  if (ids.has(e.id)) throw new Error(`duplicate id ${e.id}`);
  ids.add(e.id);
  if (!e.style) continue;
  const key = `${e.style} ${e.subject}`;
  if (subjects.has(key)) throw new Error(`${e.id}: a second picture of ${e.subject} in ${e.style}`);
  subjects.add(key);
}
const selected = entries.filter((e) => !args.only || e.id === args.only || e.kind === args.only || e.tags.includes(args.only));
// Pictures already served are cached for a year, so an uploaded id never gets a new picture:
// a rejected one is replaced under a new id (cafe-1 → cafe-1-b) and --upload deletes the old object.
const UPLOADED = join(ROOT, "uploaded.json");
const uploaded = existsSync(UPLOADED) ? JSON.parse(readFileSync(UPLOADED, "utf8")) : {};
const missing = selected.filter((e) => !existsSync(e.file));
const reused = missing.filter((e) => uploaded[e.id]);
if (reused.length && !args.upload && !args.add && !args.publish && !args["dry-run"])
  throw new Error(
    `${reused.map((e) => e.id).join(", ")}: already uploaded and cached for a year; give the new picture a new id (e.g. ${reused[0].id}-b)`,
  );

// A picture may name its style (a product shot in the sample kind); otherwise its kind's.
const promptOf = (e) =>
  [e.prompt, defaults.style?.[e["prompt-style"] ?? e.kind] ?? defaults.style?.all].filter(Boolean).join(" ");
const sizeOf = (e) => (e.shape === "square" ? "1024x1024" : KINDS[e.kind].size);
const longOf = (e) => (e.shape === "square" ? SQUARE_LONG : KINDS[e.kind].long);
const priceOf = (e) => {
  const p = PRICE[e.model]?.[e.quality];
  if (!p) throw new Error(`${e.id}: no price for ${e.model} at ${e.quality}`);
  return sizeOf(e) === "1024x1024" ? p[0] : p[1];
};

// The missing pictures a current model can make; the others are named, and the run ends as failed.
function toGenerate() {
  const prompted = missing.filter((e) => e.prompt);
  const dead = prompted.filter((e) => !e.model || RETIRED.has(e.model));
  if (dead.length) {
    console.log(`${dead.length} entries name a retired model or none (${dead.map((e) => `${e.id}: ${e.model ?? "no model"}`).join(", ")}); give each a current model to make it`);
    if (!args["dry-run"]) process.exitCode = 1;
  }
  return prompted.filter((e) => !dead.includes(e));
}

function requestBody(e) {
  const body = { model: e.model, prompt: promptOf(e), size: sizeOf(e), quality: e.quality, n: 1 };
  // Photographs come back as high-quality JPEG (a tenth of a PNG's size; they are re-encoded as
  // WebP anyway), so a batch's output file stays small. Transparent ones need PNG.
  if (KINDS[e.kind].transparent) Object.assign(body, { output_format: "png", background: "transparent" });
  else Object.assign(body, { output_format: "jpeg", output_compression: 95 });
  return body;
}

function apiKey() {
  if (process.env.OPENAI_API_KEY) return process.env.OPENAI_API_KEY;
  const file = join(homedir(), ".config/smithable/openai.env");
  const line = readFileSync(file, "utf8").split("\n").find((l) => l.trim().startsWith("OPENAI_API_KEY="));
  if (!line) throw new Error(`OPENAI_API_KEY not found in ${file}`);
  return line.split("=").slice(1).join("=").trim().replace(/^["']|["']$/g, "");
}

async function api(path, init = {}) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${API}${path}`, { ...init, headers: { authorization: `Bearer ${apiKey()}`, ...init.headers } });
    if (res.ok) return res;
    const text = await res.text();
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
      continue;
    }
    throw new Error(`${path}: ${res.status} ${text.slice(0, 500)}`);
  }
}

// The model sometimes leaves a near-invisible frame or haze around a mark (alpha 1 to 60), which shows as
// a faint box on a dark ground: everything outside the mark's solid part (alpha 128 and up) and a 12 px
// margin becomes fully transparent, as does any alpha under 8 inside it.
async function clearHaze(input) {
  const { data, info } = await sharp(input).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  let [x0, y0, x1, y1] = [w, h, -1, -1];
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (data[(y * w + x) * 4 + 3] >= 128) [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
  const m = 12;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4 + 3;
      if (data[i] < 8 || x < x0 - m || x > x1 + m || y < y0 - m || y > y1 + m) data[i] = 0;
    }
  return sharp(data, { raw: info }).png().toBuffer();
}

// Scales to the kind's long side (never up), encodes WebP, and writes the file. A real photograph is
// cut to 3:2 first, around its most detailed part or the centre when the manifest asks. Sharp writes no
// metadata unless asked, so the camera's and the source's are left behind (credits.json keeps
// what is owed).
async function store(e, input) {
  const kind = KINDS[e.kind];
  mkdirSync(dirname(e.file), { recursive: true });
  if (kind.transparent) input = await clearHaze(input);
  const meta = photographed(e) ? await sharp(input).metadata() : null;
  const turned = meta && meta.orientation >= 5 && meta.orientation <= 8;
  const width = turned ? meta.height : meta?.width, height = turned ? meta.width : meta?.height;
  const units = meta && Math.floor(Math.min(width / 3, height / 2, kind.long / 3));
  if (meta && (!Number.isFinite(units) || units < 1)) throw new Error(`${e.id}: photo is too small to crop to 3:2`);
  const resize = photographed(e)
    ? { width: units * 3, height: units * 2, fit: "cover", position: e["photo-position"] ?? "attention", withoutEnlargement: true }
    : { width: longOf(e), height: longOf(e), fit: e.shape === "square" ? "cover" : "inside", position: "attention", withoutEnlargement: true };
  const output = sharp(input)
    .rotate()
    .resize(resize)
    .webp({ quality: kind.quality, effort: 6, alphaQuality: kind.transparent ? 100 : 90 });
  writeFileSync(e.file, await encodedPicture(output, generated(e), e.id));
}

// Enlarged copies made by scripts/upscale.mjs: the last result for each source file, by the source's
// SHA-256, so a picture replaced since has none until it is enlarged again. Only a result "done" is
// served; a later "kept" (judged on the crop sheet, the original stays) withdraws it.
const UPSCALED = join(ROOT, "images", "upscaled");
const UPSCALE_RESULTS = join(UPSCALED, "results.jsonl");
const upscaled = new Map([...current(readResults(UPSCALE_RESULTS))].filter(([, r]) => r.status === "done"));

// The served widths above the stored copy, each with its own address and hash (the stored copy stays
// url, width and height, as old readers know them).
function widthsOf(e, hash, width, height) {
  const r = upscaled.get(hash);
  const served = new Set(r ? widthsFor({ ...e, width }, r.master) : []);
  return (r?.widths ?? [])
    .filter((w) => served.has(w))
    .map((w) => ({ w, file: join(UPSCALED, e.kind, `${e.id}-${w}.webp`) }))
    .filter(({ w, file }) => w > width && existsSync(file))
    .map(({ w, file }) => ({ width: w, height: Math.round((height * w) / width), url: `${IMAGES_URL}/${e.kind}/${e.id}-${w}.webp`, sha256: sha256(file) }));
}

async function describe(e) {
  const style = styles.find((x) => x.id === e.style);
  const pictureKind = generated(e) ? (style?.drawn ? "ai-drawn" : "ai-realistic") : "photograph";
  const img = sharp(e.file);
  const { width, height } = await img.metadata();
  const hash = sha256(e.file);
  const widths = widthsOf(e, hash, width, height);
  const { dominant, channels } = await img.stats();
  const hex = `#${[dominant.r, dominant.g, dominant.b].map((c) => c.toString(16).padStart(2, "0")).join("")}`;
  const mean = channels.slice(0, 3).map((c) => c.mean);
  const luminance = (0.2126 * mean[0] + 0.7152 * mean[1] + 0.0722 * mean[2]) / 255;
  const warmth = mean[0] - mean[2];
  return {
    id: e.id,
    kind: e.kind,
    url: `${IMAGES_URL}/${e.kind}/${e.id}.webp`,
    alt: e.alt,
    tags: e.tags,
    ...(style ? { style: style.id, subject: e.subject } : {}),
    ...(style && style.kind !== pictureKind ? { pictureKind } : {}),
    sha256: hash,
    width,
    height,
    bytes: readFileSync(e.file).length,
    orientation: width > height * 1.1 ? "landscape" : height > width * 1.1 ? "portrait" : "square",
    tone: luminance > 0.6 ? "light" : luminance < 0.3 ? "dark" : "mid",
    temperature: warmth > 15 ? "warm" : warmth < -10 ? "cool" : "neutral",
    color: hex,
    source: e.photo ? "wikimedia-commons" : e.pixabay ? "pixabay" : e.wordpress ? "wordpress-photo-directory" : e.from && !madeBy(e) ? "file" : e.model,
    // A photograph or made to look like one (heroes and samples, the abstract heroes included);
    // marks, and the pictures of a drawn style (pastel, ink wash), are not.
    photo: !KINDS[e.kind].transparent && !style?.drawn,
    // Made by an image model, so an app that places it says so (generated: true, the AI badge);
    // a real photograph is not, and carries where it is from instead.
    generated: generated(e),
    // An enlarged real photograph stays generated: false (no AI badge); its credit says how it was enlarged.
    ...(photographed(e) ? { credit: widths.length ? { ...credits[e.id], enlarged: "with an AI model (Real-ESRGAN)" } : credits[e.id] } : {}),
    ...(e.uses ? { uses: e.uses } : {}),
    ...(e.quiet ? { quiet: e.quiet } : {}),
    ...(widths.length ? { upscaled: true, widths } : {}),
  };
}

// A copied file says it was made by an image model by naming the model in the manifest.
// A photographed picture comes from one of the photo sources, and carries their credit.
function photographed(e) {
  return Boolean(e.photo || e.pixabay || e.wordpress);
}
// (entries default their model, so the manifest as written is read).
const copiedByModel = new Set(manifest.images.filter((m) => m.from && m.model).map((m) => m.id));
const madeBy = (e) => copiedByModel.has(e.id);
const generated = (e) => !photographed(e) && (!e.from || madeBy(e));
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

async function writeIndex() {
  const present = entries.filter((e) => existsSync(e.file));
  const index = [];
  for (const e of present) index.push(await describe(e));
  index.sort((a, b) => a.id.localeCompare(b.id));
  const last = lastVersion();
  if (last) assertKept(last.entries, index.map(asVersioned), named, (id) => !entries.some((e) => e.id === id));
  writeFileSync(join(ROOT, "index.json"), `${JSON.stringify(index, null, 2)}\n`);
  console.log(`index.json: ${index.length} of ${entries.length} pictures`);
  return index;
}

function upscaleFiles(entry, result) {
  if (!result) return [];
  return ["", ...result.widths.map((width) => `-${width}`)]
    .map((suffix) => join(UPSCALED, entry.kind, `${entry.id}${suffix}.webp`))
    .filter((file) => existsSync(file));
}

async function checkProvenance(pictures, { complete = false } = {}) {
  let originals = 0;
  let copies = 0;
  // A partial local checkout may be checked on purpose; --complete is for before staging a catalogue.
  const missing = complete ? pictures.filter((e) => generated(e) && !existsSync(e.file)).map((e) => e.id) : [];
  if (missing.length) throw new Error(`${missing.length} generated pictures have no local file: ${missing.join(", ")}`);
  for (const entry of pictures) {
    if (!generated(entry) || !existsSync(entry.file)) continue;
    await assertGeneratedWebp(entry.file, entry.id);
    originals++;
    for (const file of upscaleFiles(entry, upscaled.get(sha256(entry.file)))) {
      await assertGeneratedWebp(file, file);
      copies++;
    }
  }
  if (pictures.some(generated) && !originals) throw new Error("No local generated WebPs to check");
  console.log(`IPTC statement verified on ${originals} generated originals and ${copies} local upscale copies`);
}

function replaceImage(file, bytes) {
  const temporary = `${file}.provenance-${process.pid}.tmp`;
  writeFileSync(temporary, bytes, { flag: "wx" });
  try {
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

async function backfillProvenance(pictures) {
  for (const entry of pictures) {
    if (!generated(entry) || !existsSync(entry.file)) continue;
    const previous = readFileSync(entry.file);
    const original = await backfillGeneratedWebp(previous, entry.id);
    const oldHash = createHash("sha256").update(previous).digest("hex");
    const result = upscaled.get(oldHash);
    const copies = [];
    for (const file of upscaleFiles(entry, result)) {
      const before = readFileSync(file);
      const after = await backfillGeneratedWebp(before, file);
      if (after !== before) copies.push([file, after]);
    }
    for (const [file, bytes] of copies) replaceImage(file, bytes);
    if (original === previous) continue;
    if (result) {
      const hash = createHash("sha256").update(original).digest("hex");
      // Keep the old record and write the new association before swapping the source.
      // A retry finds the upscales whether the source swap happened or not.
      if (!upscaled.has(hash)) {
        const updated = { ...result, sha256: hash };
        appendFileSync(UPSCALE_RESULTS, `${JSON.stringify(updated)}\n`);
        upscaled.set(hash, updated);
      }
    }
    replaceImage(entry.file, original);
  }
  await checkProvenance(pictures);
}

// A version of the library: the styles and the entries, each file named by its SHA-256 under
// images/files/, so a version once published never changes (look picker, step 1). index.json
// stays as it was for the CLI that reads it; latest.json names the latest version.
const VERSIONS = join(ROOT, "versions");
const knownVersions = () =>
  existsSync(VERSIONS) ? readdirSync(VERSIONS).filter((n) => /^\d{4}-\d{2}-\d{2}\.\d+\.json$/.test(n)).sort(byVersion) : [];

/** The last version, those never published aside. */
function lastVersion() {
  const name = knownVersions().filter((n) => !NEVER_PUBLISHED.includes(n.replace(/\.json$/, ""))).at(-1);
  return name && JSON.parse(readFileSync(join(VERSIONS, name), "utf8"));
}

// The ids --add names: what may differ from the last version.
const named = [...new Set((args.add ?? "").split(",").map((id) => id.trim()).filter(Boolean))];
async function writeVersion(index) {
  await checkProvenance(entries);
  index ??= await writeIndex();
  const body = {
    styles,
    entries: index.map(asVersioned),
  };
  return saveVersion(body);
}

function saveVersion(body) {
  mkdirSync(VERSIONS, { recursive: true });
  const known = knownVersions();
  const latest = known.at(-1);
  if (latest) {
    const { version, ...was } = JSON.parse(readFileSync(join(VERSIONS, latest), "utf8"));
    if (JSON.stringify(was) === JSON.stringify(body)) {
      writeLatest(version);
      console.log(`versions: ${version} is current`);
      return version;
    }
  }
  const day = new Date().toISOString().slice(0, 10);
  const n = Math.max(0, ...known.filter((v) => v.startsWith(`${day}.`)).map((v) => Number(v.split(".")[1]))) + 1;
  const version = `${day}.${n}`;
  const file = join(VERSIONS, `${version}.json`);
  if (existsSync(file)) throw new Error(`${file} exists; a version is never rewritten`);
  writeFileSync(file, `${JSON.stringify({ version, ...body }, null, 2)}\n`);
  writeLatest(version);
  console.log(`versions/${version}.json written; commit it with latest.json`);
  return version;
}
const writeLatest = (version) =>
  writeFileSync(join(ROOT, "latest.json"), `${JSON.stringify({ version, index: `versions/${version}.json` }, null, 2)}\n`);
const byVersion = (a, b) => {
  const [da, na] = a.split("."), [db, nb] = b.split(".");
  return da.localeCompare(db) || Number(na) - Number(nb);
};

async function pool(items, n, fn) {
  const queue = [...items];
  const failures = [];
  await Promise.all(
    Array.from({ length: n }, async () => {
      for (let e = queue.shift(); e; e = queue.shift()) {
        try {
          await fn(e);
        } catch (err) {
          failures.push(e.id);
          console.error(`✗ ${e.id}: ${err.message}`);
        }
      }
    }),
  );
  return failures;
}

function dryRun() {
  const toMake = toGenerate();
  const byModel = {};
  for (const e of toMake) {
    const key = `${e.model} ${e.quality} ${sizeOf(e)}`;
    byModel[key] ??= { count: 0, cost: 0 };
    byModel[key].count++;
    byModel[key].cost += priceOf(e);
  }
  for (const e of missing) console.log(`${e.kind}/${e.id}  ${e.from ? `from ${e.from}` : e.photo ? `photo ${e.photo}` : e.pixabay ? `pixabay ${e.pixabay}` : e.wordpress ? `wordpress ${e.wordpress}` : `${e.model} ${e.quality}: ${promptOf(e)}`}`);
  console.log(`\n${missing.filter((e) => !e.prompt).length} to copy or fetch, ${toMake.length} to generate, ${selected.length - missing.length} present`);
  let total = 0;
  for (const [key, { count, cost }] of Object.entries(byModel)) {
    console.log(`  ${String(count).padStart(4)} × ${key}: $${cost.toFixed(2)}`);
    total += cost;
  }
  const batchable = toMake.filter((e) => BATCH_MODELS.has(e.model)).reduce((s, e) => s + priceOf(e), 0);
  console.log(`  total $${total.toFixed(2)} direct; $${(total - batchable / 2).toFixed(2)} with --batch (${[...BATCH_MODELS].join(", ")} at half price)`);
}

// Real photographs: CC0 or public domain on Wikimedia Commons, the licence read again from the
// file's own page when fetched (find-photos.mjs only proposes). What the credits file of an app
// lists is kept in credits.json: the page, the author as Commons gives it, the licence, the date.
const CREDITS = join(ROOT, "credits.json");
const credits = existsSync(CREDITS) ? JSON.parse(readFileSync(CREDITS, "utf8")) : {};

async function fetchPhotos() {
  for (const e of missing.filter((m) => m.photo)) {
    const file = await commonsFile(e.photo);
    if (!file.licence.ok)
      throw new Error(file.licence.copiedFrom
        ? `${e.id}: ${file.page} is a copy of a picture from ${file.licence.copiedFrom}, whose CC0 mark is its uploader's word`
        : `${e.id}: ${file.page} is ${file.licence.name}${file.licence.restricted ? " with restrictions" : ""}, not CC0 or public domain without restrictions`);
    // Commons scales on its side; twice the kind's size leaves room for the 3:2 cut.
    const { url } = await commonsFile(e.photo, KINDS[e.kind].long * 2);
    const res = await fetch(url, { headers: { "user-agent": UA } });
    if (!res.ok) throw new Error(`${e.id}: ${url} answered ${res.status}`);
    await store(e, Buffer.from(await res.arrayBuffer()));
    credits[e.id] = {
      page: file.page,
      author: file.licence.author,
      licence: file.licence.name,
      ...(file.licence.url ? { licenceUrl: file.licence.url } : {}),
      fetched: new Date().toISOString().slice(0, 10),
    };
    writeFileSync(CREDITS, `${JSON.stringify(Object.fromEntries(Object.entries(credits).sort()), null, 2)}\n`);
    console.log(`✓ ${e.kind}/${e.id} (${file.licence.name}, ${file.page})`);
  }
}

// Pixabay's pictures from before its licence change (pixabay.mjs, README): the picture is looked up
// again by its id through the API (PIXABAY_API_KEY), the rule checked again on what the API says
// now, and the evidence written to evidence/pixabay/<id>.json beside the credit. The key is in the
// request only, never in a file or a message.
async function fetchPixabay() {
  const todo = missing.filter((m) => m.pixabay);
  if (!todo.length) return;
  const key = process.env.PIXABAY_API_KEY;
  if (!key) throw new Error("PIXABAY_API_KEY is not set: the pixabay: entries need it");
  for (const e of todo) {
    const res = await fetch(`https://pixabay.com/api/?${new URLSearchParams({ key, id: String(e.pixabay) })}`, { headers: { "user-agent": UA } });
    if (!res.ok) throw new Error(`${e.id}: Pixabay answered ${res.status}`);
    const hit = (await res.json()).hits?.[0];
    if (!hit || hit.id !== e.pixabay) throw new Error(`${e.id}: Pixabay has no picture ${e.pixabay}`);
    const why = refusal(hit);
    if (why) throw new Error(`${e.id}: Pixabay ${e.pixabay} does not meet the rule: ${why}`);
    const img = await fetch(hit.largeImageURL, { headers: { "user-agent": UA } });
    if (!img.ok) throw new Error(`${e.id}: the picture answered ${img.status}`);
    await store(e, Buffer.from(await img.arrayBuffer()));
    const fetched = new Date().toISOString().slice(0, 10);
    const uploaded = uploadDate(hit.previewURL);
    const evidence = `evidence/pixabay/${hit.id}.json`;
    mkdirSync(join(ROOT, "evidence", "pixabay"), { recursive: true });
    writeFileSync(join(ROOT, evidence), `${JSON.stringify({
      pixabayId: hit.id,
      page: hit.pageURL,
      uploaded,
      uploadedFrom: new URL(hit.previewURL).pathname,
      rule: `uploaded before ${CUTOFF} and id at most ${THRESHOLD_ID} (the licence changed ${LICENCE_CHANGE}; README, Pixabay)`,
      wayback: await wayback(hit.pageURL, (u) => fetch(u, { headers: { "user-agent": UA } })),
      author: hit.user,
      tags: hit.tags,
      size: { original: [hit.imageWidth, hit.imageHeight], fetched: "1280 px long side (largeImageURL)" },
      fetched,
    }, null, 2)}\n`);
    credits[e.id] = { page: hit.pageURL, author: hit.user, licence: "CC0 1.0 (Pixabay, published before " + LICENCE_CHANGE + ")", uploaded, evidence, fetched };
    writeFileSync(CREDITS, `${JSON.stringify(Object.fromEntries(Object.entries(credits).sort()), null, 2)}\n`);
    console.log(`✓ ${e.kind}/${e.id} (Pixabay ${hit.id}, uploaded ${uploaded})`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

// The WordPress Photo Directory (wordpress.mjs, README): the photo's own page is read again, its
// CC0 statement, picture and author taken from its structured data and refused when it does not
// say so plainly, and the page as read kept as evidence/wordpress/<id>.json beside the credit.
async function fetchWordPress() {
  for (const e of missing.filter((m) => m.wordpress)) {
    const page = pageOf(e.wordpress);
    const res = await fetch(page, { headers: { "user-agent": UA } });
    if (!res.ok) throw new Error(`${e.id}: ${page} answered ${res.status}`);
    const read = readPhotoPage(await res.text(), e.wordpress);
    if (read.refused) throw new Error(`${e.id}: WordPress photo ${e.wordpress} refused: ${read.refused}`);
    const img = await fetch(read.image, { headers: { "user-agent": UA } });
    if (!img.ok) throw new Error(`${e.id}: the picture answered ${img.status}`);
    await store(e, Buffer.from(await img.arrayBuffer()));
    const fetched = new Date().toISOString().slice(0, 10);
    const evidence = `evidence/wordpress/${e.wordpress}.json`;
    mkdirSync(join(ROOT, "evidence", "wordpress"), { recursive: true });
    writeFileSync(join(ROOT, evidence), `${JSON.stringify({
      photoId: e.wordpress,
      page,
      stated: { licence: read.licence, author: read.author, image: read.image },
      rule: "the photo page's structured data names CC0 1.0 (README, WordPress Photo Directory)",
      fetched,
    }, null, 2)}\n`);
    credits[e.id] = { page, author: read.author, licence: "CC0 1.0 (WordPress Photo Directory)", evidence, fetched };
    writeFileSync(CREDITS, `${JSON.stringify(Object.fromEntries(Object.entries(credits).sort()), null, 2)}\n`);
    console.log(`✓ ${e.kind}/${e.id} (WordPress ${e.wordpress}, ${read.author})`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function copyFiles() {
  await fetchPhotos();
  await fetchPixabay();
  await fetchWordPress();
  for (const e of missing.filter((m) => m.from)) {
    const source = resolve(ROOT, e.from.replace(/^~(?=\/)/, homedir()));
    await store(e, e.wide ? await wideSheet(source, e.wide) : source);
    console.log(`✓ ${e.kind}/${e.id} (from ${e.from})`);
  }
}

async function generate() {
  await copyFiles();
  const toMake = toGenerate();
  let tokens = 0;
  const failures = await pool(toMake, Number(args.concurrency), async (e) => {
    const res = await api("/images/generations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(requestBody(e)),
    });
    const json = await res.json();
    tokens += json.usage?.output_tokens ?? 0;
    await store(e, Buffer.from(json.data[0].b64_json, "base64"));
    console.log(`✓ ${e.kind}/${e.id}`);
  });
  console.log(`${toMake.length - failures.length} generated, ${failures.length} failed${failures.length ? `: ${failures.join(", ")}` : ""}; ${tokens} image tokens`);
}

// One batch per model (the Batch API takes one model per file); the batch ids are kept in batches.json.
const BATCHES = join(ROOT, "batches.json");
const readBatches = () => (existsSync(BATCHES) ? JSON.parse(readFileSync(BATCHES, "utf8")) : []);

async function batch(step) {
  if (step === "submit") {
    await copyFiles();
    const toMake = toGenerate();
    const direct = toMake.filter((e) => !BATCH_MODELS.has(e.model));
    if (direct.length) console.log(`${direct.length} entries use a model the Batch API does not take (${direct[0].model}); run them without --batch`);
    const batches = readBatches();
    for (const model of new Set(toMake.map((e) => e.model).filter((m) => BATCH_MODELS.has(m)))) {
      const lines = toMake
        .filter((e) => e.model === model)
        .map((e) => JSON.stringify({ custom_id: e.id, method: "POST", url: "/v1/images/generations", body: requestBody(e) }));
      const form = new FormData();
      form.append("purpose", "batch");
      form.append("file", new Blob([`${lines.join("\n")}\n`]), `${model}.jsonl`);
      const file = await (await api("/files", { method: "POST", body: form })).json();
      const created = await (
        await api("/batches", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ input_file_id: file.id, endpoint: "/v1/images/generations", completion_window: "24h" }),
        })
      ).json();
      batches.push({ id: created.id, model, count: lines.length, submitted: new Date().toISOString() });
      console.log(`submitted ${created.id}: ${lines.length} × ${model}`);
    }
    writeFileSync(BATCHES, `${JSON.stringify(batches, null, 2)}\n`);
    return;
  }
  const batches = readBatches();
  for (const b of batches.filter((x) => !x.fetched)) {
    const info = await (await api(`/batches/${b.id}`)).json();
    console.log(`${b.id} (${b.count} × ${b.model}): ${info.status}, ${info.request_counts?.completed ?? 0} done, ${info.request_counts?.failed ?? 0} failed`);
    if (step !== "fetch" || info.status !== "completed") continue;
    const byId = new Map(entries.map((e) => [e.id, e]));
    for (const fileId of [info.output_file_id, info.error_file_id].filter(Boolean)) {
      // Line by line: the output file holds every picture in base64 and may be hundreds of MB.
      const res = await api(`/files/${fileId}/content`);
      for await (const line of createInterface({ input: Readable.fromWeb(res.body), crlfDelay: Infinity })) {
        if (!line.trim()) continue;
        const row = JSON.parse(line);
        const e = byId.get(row.custom_id);
        const data = row.response?.body?.data?.[0]?.b64_json;
        if (!e || !data) {
          console.error(`✗ ${row.custom_id}: ${JSON.stringify(row.error ?? row.response?.body?.error ?? "no picture")}`);
          continue;
        }
        await store(e, Buffer.from(data, "base64"));
        console.log(`✓ ${e.kind}/${e.id}`);
      }
    }
    b.fetched = new Date().toISOString();
  }
  if (step === "fetch") writeFileSync(BATCHES, `${JSON.stringify(batches, null, 2)}\n`);
}

// A grid of thumbnails per kind with each id under its picture.
async function sheets() {
  // A review folder gets the sheets of the kind under review, never every kind's.
  if (args.out && !args.only) throw new Error("--out needs --only <kind>, so the folder gets only the sheets asked for");
  for (const dir of [join(ROOT, "sheets"), args.out]) mkdirSync(dir, { recursive: true });
  const cell = 300;
  const label = 22;
  const cols = 6;
  // Square samples have sheets of their own, so none is cut to 3:2.
  for (const [kind, shape] of [...Object.keys(KINDS).map((k) => [k]), ["sample", "square"]]) {
    const present = selected.filter((e) => e.kind === kind && e.shape === shape && existsSync(e.file));
    if (!present.length) continue;
    for (let page = 0; page * 48 < present.length; page++) {
      const slice = present.slice(page * 48, page * 48 + 48);
      const rows = Math.ceil(slice.length / cols);
      const height = sizeOf(slice[0]) === "1536x1024" ? Math.round(cell * (2 / 3)) : cell;
      const composites = [];
      for (const [i, e] of slice.entries()) {
        const left = (i % cols) * cell;
        const top = Math.floor(i / cols) * (height + label);
        if (KINDS[kind].transparent) {
          // A mark is drawn as is, with no tile behind it: on white and on the dark shell's ground side by side.
          const half = cell / 2;
          for (const [j, ground] of ["#ffffff", "#101b2a"].entries()) {
            const mark = await sharp(e.file).resize(half - 24, height - 24, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } }).toBuffer();
            const tile = await sharp({ create: { width: half - 2, height: height - 4, channels: 4, background: ground } })
              .composite([{ input: mark, gravity: "center" }])
              .png()
              .toBuffer();
            composites.push({ input: tile, left: left + 1 + j * half, top: top + 2 });
          }
        } else composites.push({ input: await sharp(e.file).resize(cell - 4, height - 4, { fit: "cover" }).toBuffer(), left: left + 2, top: top + 2 });
        const text = e.id.replace(/&/g, "&amp;").replace(/</g, "&lt;");
        composites.push({
          input: Buffer.from(`<svg width="${cell}" height="${label}"><text x="4" y="16" font-family="sans-serif" font-size="13" fill="#ddd">${text}</text></svg>`),
          left,
          top: top + height,
        });
      }
      const name = `sheet-${kind}${shape ? `-${shape}` : ""}${page ? `-${page + 1}` : ""}.jpg`;
      const jpeg = await sharp({ create: { width: cols * cell, height: rows * (height + label), channels: 3, background: "#222" } })
        .composite(composites)
        .jpeg({ quality: 85 })
        .toBuffer();
      // In the repository for anyone browsing it, and in --out for review.
      for (const dir of [join(ROOT, "sheets"), args.out]) writeFileSync(join(dir, name), jpeg);
      console.log(`${name}: ${slice.length} pictures`);
    }
  }
}

function run(command, commandArgs, env = process.env) {
  const result = spawnSync(command, commandArgs, { cwd: ROOT, stdio: "inherit", env });
  if (result.status !== 0) throw new Error(`${command} ${commandArgs.join(" ")} failed`);
}

function docsBucket() {
  const bucket = process.env.SMITHABLE_DOCS_BUCKET;
  if (!bucket) throw new Error("set SMITHABLE_DOCS_BUCKET to the docs site's bucket name");
  // A key limited to images/ in ~/.config/smithable/images.env when there is one (KEY=value lines),
  // else the default AWS profile. Its values are passed to aws, never printed.
  const file = join(homedir(), ".config/smithable/images.env");
  const scoped = existsSync(file)
    ? Object.fromEntries(
        readFileSync(file, "utf8")
          .split("\n")
          .map((l) => l.trim().match(/^([A-Z_]+)=["']?(.*?)["']?$/))
          .filter(Boolean)
          .map((m) => [m[1], m[2]]),
      )
    : {};
  console.log(existsSync(file) ? `using the key in ${file}` : "using the default AWS profile");
  const env = { ...process.env, ...scoped };
  return { bucket, env };
}

// The two files the site caches, asked for again.
function refresh(env) {
  const distribution = process.env.SMITHABLE_DOCS_DISTRIBUTION;
  if (distribution) run("aws", ["cloudfront", "create-invalidation", "--distribution-id", distribution, "--paths", "/images/index.json", "/images/latest.json", "--query", "Invalidation.Id", "--output", "text"], env);
  else console.log("set SMITHABLE_DOCS_DISTRIBUTION to refresh the cached index at once; otherwise it updates within a day");
}

// index.json, then last the pointer to the latest version.
function pointers(bucket, env, version) {
  run("aws", ["s3", "cp", "index.json", `s3://${bucket}/images/index.json`, "--content-type", "application/json", "--cache-control", "public, max-age=86400"], env);
  run("aws", ["s3", "cp", "latest.json", `s3://${bucket}/images/latest.json`, "--content-type", "application/json", "--cache-control", "public, max-age=300"], env);
  console.log(`latest.json: ${version}`);
  refresh(env);
}

// The pictures to the docs site's bucket, cached for a year: a picture's id never changes what it shows.
async function upload() {
  const { bucket, env } = docsBucket();
  // What goes up is decided by the version being published (upload-plan.mjs): only its entries' files,
  // never another picture lying in images/, and never a version listed as never published.
  const index = await writeIndex();
  const version = await writeVersion(index);
  const plan = planUpload(index, readdirSync(VERSIONS));
  // Every file a published version names must be here or already in the bucket, or nothing goes up.
  const here = new Map(plan.byHash.map((f) => [f.key.replace(/^images\/files\/|\.webp$/g, ""), join(ROOT, f.src)]));
  const versionFiles = plan.versions;
  const inBucket = (key) => spawnSync("aws", ["s3api", "head-object", "--bucket", bucket, "--key", key], { env, stdio: "ignore" }).status === 0;
  const named = new Set(versionFiles.flatMap((n) => JSON.parse(readFileSync(join(VERSIONS, n), "utf8")).entries.flatMap((x) => [x.sha256, ...(x.widths ?? []).map((w) => w.sha256)])));
  const lost = [...named].filter((h) => !here.has(h) && !inBucket(`images/files/${h}.webp`));
  if (lost.length) throw new Error(`${lost.length} files a version names are neither here nor in the bucket (${lost[0]} …); nothing uploaded`);
  const stage = (dir, files) => {
    rmSync(join(ROOT, dir), { recursive: true, force: true });
    mkdirSync(join(ROOT, dir));
    for (const { src, key } of files) {
      const to = join(ROOT, dir, key.replace(/^images\/(files\/)?/, ""));
      mkdirSync(dirname(to), { recursive: true });
      try {
        linkSync(join(ROOT, src), to);
      } catch {
        copyFileSync(join(ROOT, src), to); // another file system
      }
    }
  };
  stage(".served", plan.byId);
  run("aws", ["s3", "sync", ".served/", `s3://${bucket}/images/`, "--cache-control", "public, max-age=31536000", "--content-type", "image/webp"], env);
  rmSync(join(ROOT, ".served"), { recursive: true, force: true });
  // Ids gone from the manifest (rejected and replaced under a new id) leave the bucket; withdrawn ones stay.
  const inManifest = new Map(entries.map((e) => [e.id, e.kind]));
  for (const [id, kind] of Object.entries(uploaded))
    if (!inManifest.has(id) && !withdrawn.has(id)) {
      run("aws", ["s3", "rm", `s3://${bucket}/images/${kind}/${id}.webp`], env);
      delete uploaded[id];
    }
  for (const e of entries) if (existsSync(e.file)) uploaded[e.id] = e.kind;
  const sorted = Object.fromEntries(Object.entries(uploaded).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(UPLOADED, `${JSON.stringify(sorted, null, 2)}\n`);
  console.log(`uploaded.json: ${Object.keys(sorted).length} pictures served; commit it`);
  // Each file again under its SHA-256, never overwritten, then the versions (never changed once
  // there), then the index (cached for a day; invalidated at CloudFront when
  // SMITHABLE_DOCS_DISTRIBUTION names the distribution), and last the pointer to the latest, so a
  // reader never sees a version whose files are not up yet.
  const staged = join(ROOT, ".files");
  rmSync(staged, { recursive: true, force: true });
  mkdirSync(staged);
  for (const [hash, file] of here) {
    try {
      linkSync(file, join(staged, `${hash}.webp`));
    } catch {
      copyFileSync(file, join(staged, `${hash}.webp`)); // another file system
    }
  }
  run("aws", ["s3", "sync", ".files/", `s3://${bucket}/images/files/`, "--size-only", "--cache-control", "public, max-age=31536000, immutable", "--content-type", "image/webp"], env);
  rmSync(staged, { recursive: true, force: true });
  // A version is created only if the bucket has none of that name (S3's If-None-Match); one
  // already there must be the same bytes, or another checkout published a different one.
  for (const n of versionFiles) {
    const key = `images/versions/${n}`;
    const put = spawnSync("aws", ["s3api", "put-object", "--bucket", bucket, "--key", key, "--body", join(VERSIONS, n), "--if-none-match", "*", "--content-type", "application/json", "--cache-control", "public, max-age=31536000, immutable"], { env, encoding: "utf8" });
    if (put.status === 0) continue;
    if (!/PreconditionFailed|412/.test(put.stderr)) throw new Error(`${key}: ${put.stderr.trim()}`);
    const remote = spawnSync("aws", ["s3", "cp", `s3://${bucket}/${key}`, "-"], { env, maxBuffer: 64 * 1024 * 1024 });
    if (remote.status !== 0 || !Buffer.from(remote.stdout).equals(readFileSync(join(VERSIONS, n))))
      throw new Error(`${key} is already in the bucket with other content; a version is never changed, make a new one`);
  }
  pointers(bucket, env, version);
}

// Every picture and the index in one tarball, to attach to a GitHub release for offline use.
function tar() {
  const name = `images-${new Date().toISOString().slice(0, 10)}.tar`;
  run("tar", ["-cf", name, "images", "index.json"]);
  console.log(`${name}: gh release create images-${name.slice(7, 17)} ${name}`);
}

// The next version from the last one, whatever pictures lie here: the named entries added, or changed as
// index.json has them, and every other entry as it was published. Commit what it writes, then --publish.
async function add() {
  const last = lastVersion();
  if (!last) throw new Error("there is no version to add to: --version writes the first");
  const file = join(ROOT, "index.json");
  const index = JSON.parse(readFileSync(file, "utf8"));
  for (const id of named) {
    if (last.entries.some((x) => x.id === id)) continue;
    // A new one is described from its file here, also when index.json has it already.
    const e = entries.find((x) => x.id === id);
    if (!e) throw new Error(`${id} is not in manifest.yml`);
    if (!existsSync(e.file)) throw new Error(`${id} has no picture in images/ yet: make it first (--only ${id})`);
    const at = index.findIndex((x) => x.id === id);
    index.splice(at < 0 ? index.length : at, at < 0 ? 0 : 1, await describe(e));
  }
  index.sort((a, b) => a.id.localeCompare(b.id));
  const next = nextEntries(last.entries, index, named);
  writeFileSync(file, `${JSON.stringify(index, null, 2)}\n`);
  const version = saveVersion({ styles: last.styles, entries: next });
  for (const e of newPictures(last.entries, next)) uploaded[e.id] = e.kind;
  writeFileSync(UPLOADED, `${JSON.stringify(Object.fromEntries(Object.entries(uploaded).sort(([a], [b]) => a.localeCompare(b))), null, 2)}\n`);
  console.log(`${version}: ${last.entries.length} entries of ${last.version} kept, ${next.length - last.entries.length} added`);
}

// Sends the last version as it is committed, and decides nothing: the pictures that the version the
// site serves did not have, each of which must lie here with the very bytes the version names, then
// the version, index.json and latest.json. No picture and no version already in the bucket is ever overwritten.
async function publish(dry) {
  const version = lastVersion();
  if (!version) throw new Error("there is no version to publish");
  const pointer = JSON.parse(readFileSync(join(ROOT, "latest.json"), "utf8"));
  if (pointer.version !== version.version || pointer.index !== `versions/${version.version}.json`) throw new Error(`latest.json does not name ${version.version}`);
  const index = JSON.parse(readFileSync(join(ROOT, "index.json"), "utf8"));
  if (JSON.stringify(index.map(asVersioned)) !== JSON.stringify(version.entries)) throw new Error(`index.json does not say what ${version.version} says`);
  // The dry run asks the site and needs no key; the real one asks the bucket itself, past every cache.
  const { bucket, env } = dry ? {} : docsBucket();
  const read = async (key) => {
    if (dry) {
      const answer = await fetch(`${IMAGES_URL.replace(/images$/, "")}${key}`, { cache: "no-store" });
      if (!answer.ok) throw new Error(`${key} answers ${answer.status}`);
      return Buffer.from(await answer.arrayBuffer());
    }
    const got = spawnSync("aws", ["s3", "cp", `s3://${bucket}/${key}`, "-"], { env, maxBuffer: 64 * 1024 * 1024 });
    if (got.status !== 0) throw new Error(`${key}: ${String(got.stderr).trim()}`);
    return Buffer.from(got.stdout);
  };
  // The marks (ETags) of the two files that are replaced, taken before they are read: each is put only
  // while it still has its mark, which the bucket itself checks, so two publishing at once cannot mix.
  const markOf = (key) => {
    if (dry) return undefined;
    const head = spawnSync("aws", ["s3api", "head-object", "--bucket", bucket, "--key", key, "--query", "ETag", "--output", "text"], { env, encoding: "utf8" });
    if (head.status !== 0 || !head.stdout.trim()) throw new Error(`${key}: ${head.stderr.trim() || "no ETag"}`);
    return head.stdout.trim();
  };
  const marks = { "latest.json": markOf("images/latest.json"), "index.json": markOf("images/index.json") };
  const replace = (file, seconds) => {
    const put = spawnSync("aws", ["s3api", "put-object", "--bucket", bucket, "--key", `images/${file}`, "--body", join(ROOT, file), "--if-match", marks[file], "--content-type", "application/json", "--cache-control", `public, max-age=${seconds}`], { env, encoding: "utf8" });
    if (put.status !== 0) throw new Error(`${file} is left as it is (${put.stderr.trim()}): run --publish --dry-run again, it says what is still to do`);
  };
  const { version: live, index: liveIndex } = JSON.parse(await read("images/latest.json"));
  if (liveIndex !== `versions/${live}.json`) throw new Error(`the site's latest.json says ${live} and names ${liveIndex}: put that right first`);
  const serves = async (v) => readFileSync(join(VERSIONS, `${v}.json`)).equals(await read(`images/versions/${v}.json`));
  if (live === version.version && !(await serves(live))) throw new Error(`versions/${live}.json is not what the site serves under that name`);
  if (live === version.version) {
    // A run that ended between the two files left the old index: the next one puts it right.
    if (readFileSync(join(ROOT, "index.json")).equals(await read("images/index.json"))) return console.log(`${live} is what the site serves already; nothing to send`);
    console.log(`the site serves ${live}, but another images/index.json\n  replaced: images/index.json`);
    if (dry) return console.log("dry run: nothing sent");
    replace("index.json", 86400);
    return refresh(env);
  }
  if (!knownVersions().includes(`${live}.json`) || byVersion(`${live}.json`, `${version.version}.json`) > 0) throw new Error(`the site serves ${live}, which this checkout does not have before ${version.version}: bring it to main first`);
  // What that version names is up: it was published after its files. So it must be the one known here.
  if (!(await serves(live))) throw new Error(`versions/${live}.json is not what the site serves under that name`);
  const before = JSON.parse(readFileSync(join(VERSIONS, `${live}.json`), "utf8"));
  // What left the manifest since leaves on purpose; anything else missing, or another picture, stops it.
  assertKept(before.entries, version.entries, before.entries.map((e) => e.id), (id) => !entries.some((e) => e.id === id));
  const pictures = newPictures(before.entries, version.entries);
  // File by file, enlarged copies too: what the served version does not have in that place, or by that hash.
  const has = filesOf(before.entries), hashes = new Set(has.values());
  const all = planUpload(version.entries, []);
  const byId = all.byId.filter((f) => !has.has(f.key.replace(/^images\//, "")));
  const byHash = all.byHash.filter((f) => !hashes.has(f.key.replace(/^images\/files\/|\.webp$/g, "")));
  const names = filesOf(version.entries);
  const wrong = byId.filter((f) => !existsSync(join(ROOT, f.src)) || sha256(join(ROOT, f.src)) !== names.get(f.key.replace(/^images\//, ""))).map((f) => f.src);
  if (wrong.length) throw new Error(`Nothing sent: ${wrong.length} files ${version.version} names are not here with the bytes it names (${wrong.slice(0, 5).join(", ")}${wrong.length > 5 ? ", …" : ""})`);
  const texts = version.entries.filter((e) => before.entries.some((x) => x.id === e.id && JSON.stringify(x) !== JSON.stringify(e)));
  const key = `images/versions/${version.version}.json`;
  const kept = before.entries.filter((e) => version.entries.some((x) => x.id === e.id)).length;
  console.log(`${version.version}, where the site serves ${live}: ${kept} of its ${before.entries.length} entries kept, ${pictures.length} added, ${before.entries.length - kept} withdrawn`);
  for (const e of texts) console.log(`  its entry changed: ${e.id}`);
  for (const f of [...byId, ...byHash]) console.log(`  new: ${f.key}`);
  console.log(`  new: ${key}\n  replaced: images/index.json, images/latest.json`);
  if (dry) return console.log("dry run: nothing sent");
  const once = async (to, src, type) => {
    const put = spawnSync("aws", ["s3api", "put-object", "--bucket", bucket, "--key", to, "--body", join(ROOT, src), "--if-none-match", "*", "--content-type", type, "--cache-control", "public, max-age=31536000, immutable"], { env, encoding: "utf8" });
    if (put.status === 0) return;
    if (!/PreconditionFailed|412/.test(put.stderr)) throw new Error(`${to}: ${put.stderr.trim()}`);
    if (!(await read(to)).equals(readFileSync(join(ROOT, src)))) throw new Error(`${to} is already in the bucket with other content; nothing more sent`);
  };
  for (const f of [...byId, ...byHash]) await once(f.key, f.src, "image/webp");
  await once(key, `versions/${version.version}.json`, "application/json");
  replace("latest.json", 300);
  replace("index.json", 86400);
  console.log(`latest.json: ${version.version}`);
  refresh(env);
}

if (args.complete && (!args["check-provenance"] || ["dry-run", "upload", "tar", "sheet", "backfill-provenance", "version", "index"].some((k) => args[k])))
  throw new Error("--complete goes with --check-provenance alone");
if (args.publish) await publish(args["dry-run"]);
else if (args["dry-run"]) dryRun();
else if (args.upload) await upload();
else if (args.tar) tar();
else if (args.sheet) await sheets();
else if (args["backfill-provenance"]) await backfillProvenance(selected);
else if (args["check-provenance"]) await checkProvenance(selected, { complete: args.complete });
else if (args.version) await writeVersion();
else if (args.add) await add();
else if (args.index) {
  await copyFiles();
  await writeIndex();
}
else {
  if (args.batch) await batch(args.batch);
  else await generate();
  await writeIndex();
}
