// The local models on ONNX Runtime: on the processor, or on an NVIDIA card (CUDA). One never stands in for the other:
// a card that is asked for and cannot be used is an error. The runtime is loaded on use, so the rest works without it.
import { spawnSync } from "node:child_process";
import sharp from "sharp";

// CUDA 13 needs this driver or a newer one (NVIDIA's CUDA 13.0 release notes).
const DRIVER = 580;
// The enlargement model's fixed input: a tile and the surroundings it sees on each side, which are cut off again.
export const TILE = 192;
export const PAD = 32;
export const INPUT = TILE + 2 * PAD;
const SCALE = 4;

// The card this process can use, as one line. `smi` is NVIDIA's own tool, put in a container with the card.
export function card(smi = "nvidia-smi") {
  const { status, stdout } = spawnSync(smi, ["--query-gpu=name,driver_version,memory.total", "--format=csv,noheader"], { encoding: "utf8" });
  const line = status === 0 ? stdout.trim().split("\n")[0] : "";
  if (!line)
    throw new Error("No NVIDIA card is visible here. Start the container with --gpus all on a machine with the NVIDIA Container Toolkit. Nothing was run on the processor instead; --device cpu asks for that.");
  const driver = line.split(",")[1]?.trim() ?? "";
  if (!(Number.parseInt(driver, 10) >= DRIVER)) throw new Error(`The card's driver is ${driver || "unknown"}; version ${DRIVER} or newer is needed. Update the display driver in Windows.`);
  return line;
}

// The model as a function from its input's values and shape to its output's values.
export async function openModel(path, { device = "cpu", threads = 3 } = {}) {
  // The official builds send usage data to Microsoft unless this is set before they load (ONNX Runtime's Privacy.md).
  process.env.ORT_DISABLE_TELEMETRY = "1";
  const ort = await import("onnxruntime-node").catch((err) => {
    throw new Error(`The package onnxruntime-node is not installed (${err.code ?? err.message}).`);
  });
  const { InferenceSession, Tensor } = ort.default ?? ort;
  const session = await InferenceSession.create(path, {
    // The card alone is named: when it cannot be used, making the session fails.
    executionProviders: [device === "cuda" ? "cuda" : "cpu"],
    intraOpNumThreads: threads,
    interOpNumThreads: 1,
    // With the arena and the memory pattern on, three cut-outs took the process to 13 GB; without them, 7 GB.
    enableCpuMemArena: false,
    enableMemPattern: false,
  });
  const run = async (data, shape) => {
    const out = await session.run({ [session.inputNames[0]]: new Tensor("float32", data, shape) });
    return out[session.outputNames[0]].data;
  };
  return Object.assign(run, { runtime: `onnxruntime ${ort.env?.versions?.node ?? "unknown"} ${device}` });
}

// Real-ESRGAN 4x from src to dst (a PNG), tile by tile. Outside the picture a tile sees the nearest edge pixel.
export async function enlarge4x(run, src, dst, { signal } = {}) {
  const { data, info } = await sharp(src).removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const big = { width: width * SCALE, height: height * SCALE, channels: 3 };
  const out = Buffer.alloc(big.width * big.height * 3);
  const n = INPUT * INPUT, side = INPUT * SCALE, from = PAD * SCALE;
  const clamp = (v, max) => Math.max(0, Math.min(max - 1, v));
  for (let top = 0; top < height; top += TILE)
    for (let left = 0; left < width; left += TILE) {
      signal?.throwIfAborted();
      const input = new Float32Array(3 * n);
      for (let y = 0; y < INPUT; y++)
        for (let x = 0; x < INPUT; x++) {
          const p = (clamp(top + y - PAD, height) * width + clamp(left + x - PAD, width)) * 3;
          for (let c = 0; c < 3; c++) input[c * n + y * INPUT + x] = data[p + c] / 255;
        }
      const made = await run(input, [1, 3, INPUT, INPUT]);
      if (made.length !== 3 * side * side) throw new Error(`The enlargement model gave ${made.length} values, expected ${3 * side * side}.`);
      const w = Math.min(TILE, width - left) * SCALE, h = Math.min(TILE, height - top) * SCALE;
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++)
          for (let c = 0; c < 3; c++) {
            const value = made[c * side * side + (from + y) * side + from + x];
            if (Number.isNaN(value)) throw new Error("The enlargement model gave a value that is no number.");
            out[((top * SCALE + y) * big.width + left * SCALE + x) * 3 + c] = Math.max(0, Math.min(255, Math.round(value * 255)));
          }
    }
  await sharp(out, { raw: big, limitInputPixels: false }).png({ compressionLevel: 1 }).toFile(dst);
}
