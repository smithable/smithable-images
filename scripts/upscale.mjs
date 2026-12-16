// T1040: AI upscaling of the library's pictures, as a resumable background queue.
//
// A picture is upscaled when its width is below the minimum of one of its uses (hero 2400, filler and item page
// 1600). Real-ESRGAN (realesrgan-x4plus, ncnn-vulkan v0.2.5.0) makes a 4x PNG in a temporary folder; from it come a
// master (at most 3200 wide, WebP q92) and the widths its uses serve, each written to a temporary name and renamed.
// The 4x PNG is deleted. One line per picture goes to images/upscaled/results.jsonl; a rerun skips a source (by
// its sha256) that has a line there, unless its uses have since gained a width or its files have been replaced.
//
// Order: pictures given with --dir or --list (newly generated app pictures, which need not be in the manifest), the
// starters' heroes, other heroes, samples with marked uses, other samples. Logos and icons are never upscaled.
//
// Engines: the Windows build on the GPU when C:\Users\johan\upscale\realesrgan\realesrgan-ncnn-vulkan.exe is there
// (about 50 s a picture), else the Linux build on the CPU (UPSCALE_CPU_BIN, about 15 min a picture) at the lowest
// priority on at most 3 threads. UPSCALE_ENGINE=cpu|gpu chooses. Either way one picture at a time, and while a gate
// holds /var/lib/smithable-gate/.gate-lock no picture starts; a CPU run in progress is stopped (SIGSTOP) until the
// gate ends (SIGCONT). The lock is only looked at in /proc/locks, never taken.
//
// Check: the 4x result scaled back to the source's size is compared with the source (mean absolute difference per
// channel, 0 to 255); above OUTLIER the picture is logged as an outlier and its upscale is not used.
//
// Usage: node scripts/upscale.mjs [--limit N] [--only id,id] [--dir folder | --list file] [--dry-run]
//        node scripts/upscale.mjs --sheet [N]   crop sheet of the last N results (default 12) into sheets/upscale/
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import sharp from "sharp";
import { parse } from "yaml";
import { encodedPicture } from "./image-provenance.mjs";

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "..");
const OUT = join(ROOT, "images", "upscaled");
const RESULTS = join(OUT, "results.jsonl");
const MIN = { hero: 2400, filler: 1600, item: 1600 };
// Served widths (fact decisions.upscaling-plan): the master of up to 3200 is kept, not served.
const SERVE = { hero: [800, 1600, 2400], filler: [800, 1200, 1600], item: [800, 1200, 1600] };
const MASTER = 3200;
const OUTLIER = Number(process.env.UPSCALE_OUTLIER ?? 6);
const GATE_LOCK = "/var/lib/smithable-gate/.gate-lock";
const GPU_DIR = "/mnt/c/Users/johan/upscale/realesrgan";
const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const CPU_BIN = process.env.UPSCALE_CPU_BIN ?? join(homedir(), "repos/.session-scripts/c/upscale/bin/realesrgan-ncnn-vulkan");

// The uses of an entry: a hero is a hero and a sample an item page, which marks (`uses:` in the manifest) add to.
export function usesOf(e) {
  // A square sample (`shape: square`) is a record's small picture, served as stored (T2342).
  if (e.shape === "square") return [];
  if (e.uses?.length) return e.kind === "sample" ? [...new Set(["item", ...e.uses])] : e.uses;
  return e.kind === "hero" ? ["hero"] : e.kind === "sample" ? ["item"] : [];
}

// Priority class (lower first) and whether the picture is below one of its uses' minimum width.
export function classOf(e) {
  if (e.app) return 0;
  const starter = e.tags?.some((t) => t.startsWith("starter-"));
  if (e.kind === "hero") return starter ? 1 : 2;
  if (usesOf(e).includes("hero")) return 2;
  return e.uses?.length ? 3 : 4;
}
export const needs = (e) => usesOf(e).some((u) => e.width < MIN[u]);

// The widths served for an entry: those of its uses, up to the master's width, above the source's own width.
export function widthsFor(e, master) {
  const all = new Set(usesOf(e).flatMap((u) => SERVE[u]));
  return [...all].filter((w) => w <= master && w > e.width).sort((a, b) => a - b);
}

// The result that stands for each source, by its sha256: the last line. A picture's files are named by its id, so
// a later enlargement of another source replaces an earlier one's, which then no longer counts (a restored source is
// enlarged again). Lines with the same time are one write (the provenance backfill's new sha256).
export function current(rows, resultKey = (r) => r.sha256) {
  const wrote = new Map(rows.filter((r) => r.status === "done").map((r) => [`${r.kind}/${r.id}`, r.at]));
  const out = new Map(rows.map((r) => [resultKey(r), r]));
  for (const [sha, r] of out) if (r.status === "done" && wrote.get(`${r.kind}/${r.id}`) !== r.at) out.delete(sha);
  return out;
}

// A source with a result is skipped, unless its uses now serve a width that result did not write.
const settled = (e, r) => Boolean(r) && (r.status !== "done" || widthsFor(e, r.master).every((w) => r.widths.includes(w)));

export function queue(entries, done, resultKey = (e) => e.sha256) {
  return entries
    .filter((e) => usesOf(e).length && needs(e) && !settled(e, done.get(resultKey(e))))
    .sort((a, b) => classOf(a) - classOf(b) || a.id.localeCompare(b.id));
}

// Is the gate lock held? Read-only: the lock's inode in /proc/locks.
export function gateRunning() {
  if (!existsSync(GATE_LOCK)) return false;
  const ino = statSync(GATE_LOCK).ino;
  return readFileSync("/proc/locks", "utf8").split("\n").some((l) => l.split(/\s+/)[5]?.endsWith(`:${ino}`));
}
export const engine = () => (process.env.UPSCALE_ENGINE ?? (existsSync(join(GPU_DIR, "realesrgan-ncnn-vulkan.exe")) ? "gpu" : "cpu"));
function winPath(path) {
  const { status, stdout } = spawnSync("wslpath", ["-w", path], { encoding: "utf8" });
  if (status !== 0 || !stdout.trim()) throw new Error("Could not translate a path for the Windows upscaler.");
  return stdout.trim();
}

function windowsJob(src, dst, cancelFile) {
  const args = ["-i", winPath(src), "-o", winPath(dst), "-n", "realesrgan-x4plus"];
  if (!cancelFile) return ["./realesrgan-ncnn-vulkan.exe", args, { cwd: GPU_DIR }];
  const literal = (text) => `'${text.replaceAll("'", "''")}'`;
  // Stop the Windows process itself. A signal to its WSL proxy is not the cancellation mechanism.
  const command = `
    $ErrorActionPreference = 'Stop'
    $cancel = ${literal(winPath(cancelFile))}
    if ([IO.File]::Exists($cancel)) { exit 130 }
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = ${literal(winPath(join(GPU_DIR, "realesrgan-ncnn-vulkan.exe")))}
    $info.WorkingDirectory = ${literal(winPath(GPU_DIR))}
    $info.Arguments = ${literal(args.map((arg) => `"${arg}"`).join(" "))}
    $info.UseShellExecute = $false
    $worker = [Diagnostics.Process]::Start($info)
    try {
      while (!$worker.WaitForExit(200)) {
        if ([IO.File]::Exists($cancel)) { exit 130 }
      }
      exit $worker.ExitCode
    } finally {
      if (!$worker.HasExited) { $worker.Kill(); $worker.WaitForExit() }
      $worker.Dispose()
    }
  `;
  return [POWERSHELL, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")], {}];
}

// Runs Real-ESRGAN 4x from src to dst (a PNG); on the CPU route, paused while a gate runs.
async function upscale4x(src, dst, { signal, gateHeld = false } = {}) {
  signal?.throwIfAborted();
  const gpu = engine() === "gpu";
  const cancelFile = gpu && gateHeld ? join(dirname(dst), "cancel") : null;
  const [cmd, args, opts] = gpu
    ? windowsJob(src, dst, cancelFile)
    : ["nice", ["-n", "19", CPU_BIN, "-i", src, "-o", dst, "-n", "realesrgan-x4plus", "-m", join(dirname(CPU_BIN), "models"), "-j", "1:1:1"],
       { env: { ...process.env, LP_NUM_THREADS: "3" } }];
  const child = spawn(cmd, args, { ...opts, stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
  let stopped = false;
  const watch = gpu || gateHeld ? null : setInterval(() => {
    const g = gateRunning();
    if (g !== stopped) child.kill(g ? "SIGSTOP" : "SIGCONT");
    stopped = g;
  }, 5000);
  let killTimer;
  const stop = () => {
    if (cancelFile) {
      writeFileSync(cancelFile, "");
      return;
    }
    child.kill("SIGCONT");
    child.kill("SIGTERM");
    killTimer = setTimeout(() => child.kill("SIGKILL"), 2000);
  };
  signal?.addEventListener("abort", stop, { once: true });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  }).finally(() => {
    clearInterval(watch);
    clearTimeout(killTimer);
    signal?.removeEventListener("abort", stop);
  });
  signal?.throwIfAborted();
  if (code !== 0 || !existsSync(dst)) throw new Error(`Real-ESRGAN exit ${code}: ${err.trim().split("\n").pop()}`);
}

// Writes buf to file by a temporary name and a rename, so a reader never sees half a picture.
function put(file, buf) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, buf, { flag: "wx" });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

// Another engine than the two above is given as options.scaler: { name, run(src, dst, options), work (a scratch folder) }.
export async function enlarge(e, out = OUT, options = {}) {
  // The Windows build writes to the Windows drive. Each picture has its own temporary directory.
  const base = options.scaler?.work ?? (engine() === "gpu" ? join(GPU_DIR, "..", "work") : join(out, ".work"));
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const tmp = mkdtempSync(join(base, "picture-"));
  try {
    return await one(e, tmp, out, options);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function one(e, tmp, out, options) {
  const t0 = Date.now();
  const big = join(tmp, "upscaled.png");
  // Private drop originals are extensionless and their path stays in the private library.
  const src = e.original ? join(tmp, "original.png") : e.file;
  if (e.original) await sharp(e.file).png().toFile(src);
  await (options.scaler?.run ?? upscale4x)(src, big, options);
  const seconds = Math.round((Date.now() - t0) / 1000);
  // Check: scaled back to the source's size, how far is it from the source?
  const back = await sharp(big).resize(e.width, e.height, { kernel: "lanczos3" }).removeAlpha().raw().toBuffer();
  const orig = await sharp(src).removeAlpha().raw().toBuffer();
  let sum = 0;
  for (let i = 0; i < orig.length; i++) sum += Math.abs(orig[i] - back[i]);
  const diff = +(sum / orig.length).toFixed(2);
  const row = { id: e.id, kind: e.kind, sha256: e.sha256, from: e.width, engine: options.scaler?.name ?? engine(), seconds, diff, at: new Date().toISOString() };
  options.signal?.throwIfAborted();
  if (diff > OUTLIER) return { ...row, status: "outlier" };
  const meta = await sharp(big).metadata();
  const master = Math.min(MASTER, meta.width);
  const dir = join(out, e.kind);
  const masterFile = join(dir, `${e.id}.webp`);
  put(masterFile, await encodedPicture(sharp(big).resize(master).webp({ quality: 92, effort: 6 }), e.generated, masterFile));
  const widths = widthsFor(e, master);
  for (const w of widths) {
    const file = join(dir, `${e.id}-${w}.webp`);
    const output = sharp(big).resize(w, null, { kernel: "lanczos3" }).webp({ quality: 82, effort: 6 });
    put(file, await encodedPicture(output, e.generated, file));
  }
  return { ...row, status: "done", master, widths };
}

export function readResults(file = RESULTS) {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
}

// The library's entries with their files and sizes (index.json), joined with the manifest's marks.
export async function libraryEntries(images = join(ROOT, "images"), includeMissing = false, root = ROOT) {
  const index = JSON.parse(readFileSync(join(root, "index.json"), "utf8"));
  const marks = new Map(parse(readFileSync(join(root, "manifest.yml"), "utf8")).images.map((m) => [m.id, m]));
  return index.map((x) => ({ ...x, uses: marks.get(x.id)?.uses, shape: marks.get(x.id)?.shape, file: join(images, x.kind, `${x.id}.webp`) }))
    .filter((x) => includeMissing || existsSync(x.file));
}

// Pictures outside the manifest (newly generated app pictures): a folder, or a file with one path a line.
export async function appEntries(paths) {
  const out = [];
  for (const file of paths) {
    const { width, height } = await sharp(file).metadata();
    const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex");
    out.push({ id: basename(file).replace(/\.\w+$/, ""), kind: "app", app: true, generated: true, uses: ["hero"], file, width, height, sha256 });
  }
  return out;
}

// The top-left corner of the crop px square with the most detail (sum of absolute neighbour differences in grey).
async function busiest(file, crop) {
  const { data, info } = await sharp(file).greyscale().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  let best = [0, 0], most = -1;
  for (let y = 0; y + crop <= h; y += Math.max(1, Math.round(crop / 4)))
    for (let x = 0; x + crop <= w; x += Math.max(1, Math.round(crop / 4))) {
      let sum = 0;
      for (let j = y; j < y + crop - 1; j += 2) for (let i = x; i < x + crop - 1; i += 2) { const p = j * w + i; sum += Math.abs(data[p] - data[p + 1]) + Math.abs(data[p] - data[p + w]); }
      if (sum > most) [most, best] = [sum, [x, y]];
    }
  return best;
}

async function sheet(n) {
  // Only pictures that can be drawn, so each takes one row: its source still in the library, with a served width.
  const all = new Map((await libraryEntries()).map((e) => [e.sha256, e]));
  const rows = [...current(readResults()).values()]
    .filter((r) => r.status === "done" && all.has(r.sha256) && widthsFor(all.get(r.sha256), r.master).length)
    .sort((a, b) => a.at.localeCompare(b.at))
    .slice(-n);
  const cell = 384, gap = 8, label = 24, W = 4 * (cell + gap) + 3 * gap;
  const tiles = [];
  for (const [i, r] of rows.entries()) {
    const e = all.get(r.sha256);
    // Judged at the served size (Fable, 2026-11-20): two spots at 100% of the largest served width, Lanczos from
    // the source beside the AI's file of that width: the most detailed spot and the centre, where a face or a
    // subject usually is.
    const w = Math.max(...widthsFor(e, r.master)), k = w / e.width;
    const served = join(OUT, e.kind, `${e.id}-${w}.webp`);
    const { data: lanczos, info } = await sharp(e.file).resize(w, null, { kernel: "lanczos3" }).toBuffer({ resolveWithObject: true });
    // A picture lower or narrower than the cell (a panorama) is cut to what it has.
    const size = { width: Math.min(cell, w), height: Math.min(cell, info.height, (await sharp(served).metadata()).height) };
    const src = Math.min(Math.round(cell / k), e.width, e.height);
    const spots = [await busiest(e.file, src), [Math.round((e.width - src) / 2), Math.round((e.height - src) / 2)]];
    const parts = [];
    for (const [left, top] of spots) {
      const at = { left: Math.max(0, Math.min(Math.round(left * k), w - size.width)), top: Math.max(0, Math.min(Math.round(top * k), info.height - size.height)), ...size };
      parts.push(await sharp(lanczos).extract(at).toBuffer());
      parts.push(await sharp(served).extract(at).toBuffer());
    }
    const y = i * (cell + label + gap);
    const text = `${r.id}  ${r.from}→${w}px at 100%  diff ${r.diff}   detail: Lanczos | AI     centre: Lanczos | AI`;
    tiles.push({ input: Buffer.from(`<svg width="${W}" height="${label}"><text x="2" y="17" font-family="sans-serif" font-size="15" fill="#eee">${text}</text></svg>`), left: 0, top: y });
    parts.forEach((input, j) => tiles.push({ input, left: j * (cell + gap) + (j > 1 ? gap * 3 : 0), top: y + label }));
  }
  const stamp = new Date().toLocaleString("sv-SE", { timeZone: "Europe/Mariehamn" }).slice(0, 16).replace(" ", "-").replace(":", "");
  const file = join(ROOT, "images", "upscaled", "sheets", `${stamp}.jpg`);
  mkdirSync(dirname(file), { recursive: true });
  await sharp({ create: { width: W, height: Math.max(1, tiles.length / 5) * (cell + label + gap), channels: 3, background: "#222" } })
    .composite(tiles).jpeg({ quality: 88 }).toFile(file);
  console.log(file);
}

async function main() {
  const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
  if (process.argv.includes("--sheet")) return sheet(Number(arg("--sheet")) || 12);
  const dir = arg("--dir"), list = arg("--list");
  const app = dir ? readdirSync(dir).filter((f) => /\.(webp|png|jpe?g)$/i.test(f)).map((f) => join(dir, f))
    : list ? readFileSync(list, "utf8").split("\n").map((l) => l.trim()).filter(Boolean) : [];
  const only = arg("--only")?.split(",");
  let todo = queue([...(await appEntries(app)), ...(await libraryEntries())], current(readResults()));
  if (only) todo = todo.filter((e) => only.includes(e.id));
  todo = todo.slice(0, Number(arg("--limit")) || Infinity);
  console.log(`${todo.length} to upscale on the ${engine().toUpperCase()}`);
  if (process.argv.includes("--dry-run")) return todo.forEach((e) => console.log(classOf(e), e.id, e.width));
  const shutdown = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.once(sig, () => shutdown.abort());
  if (todo.length) mkdirSync(OUT, { recursive: true });
  for (const e of todo) {
    while (gateRunning() && !shutdown.signal.aborted)
      await sleep(30000, undefined, { signal: shutdown.signal }).catch(() => {});
    if (shutdown.signal.aborted) { process.exitCode = 130; return; }
    try {
      const row = await enlarge(e, OUT, { signal: shutdown.signal });
      appendFileSync(RESULTS, `${JSON.stringify(row)}\n`);
      console.log(`${row.status} ${e.id} ${row.seconds}s diff ${row.diff}`);
    } catch (err) {
      if (shutdown.signal.aborted) { process.exitCode = 130; return; }
      appendFileSync(RESULTS.replace(".jsonl", "-errors.jsonl"), `${JSON.stringify({ id: e.id, error: String(err.message ?? err), at: new Date().toISOString() })}\n`);
      console.log(`error ${e.id}: ${err.message ?? err}`);
    }
  }
}

if (process.argv[1] === new URL(import.meta.url).pathname) await main();
