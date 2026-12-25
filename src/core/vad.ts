import fs from "fs";
import path from "path";
import { convertToWav16kMono, readPCM16 } from "../../packages/audio";
import { DIARIZATION_CONSTANTS } from "../config/constants";
import { createLogger } from "../utils/logger";
import { makeTempDir } from "../utils/tempfiles";

const logger = createLogger("vad");

/** Interval in seconds with its log-energy. */
export type Frame = { start: number; end: number; energy: number };

/** Load audio as 16 kHz mono samples in [-1, 1], converting it with FFmpeg only when needed. */
export async function extractPCM16(inputPath: string): Promise<Float32Array> {
  try {
    return readPCM16(inputPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_WAV_FORMAT") throw error;
  }
  const directory = makeTempDir("wh");
  try {
    const converted = path.join(directory, "tmp.wav");
    await convertToWav16kMono(inputPath, converted);
    return readPCM16(converted);
  } finally {
    try {
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      logger.warn("Failed to remove temporary audio", { directory, error });
    }
  }
}

/** Samples per frame. */
export function frameSize(sampleRate: number, frameMs: number): number {
  const size = Math.floor((sampleRate * frameMs) / 1000);
  if (!Number.isFinite(size) || size < 1) throw new Error("sampleRate and frameMs must produce a positive frame size");
  return size;
}

/** Log-energy of each complete frame. */
export function computeFrameEnergies(pcm: Float32Array, sampleRate: number, frameMs: number): Frame[] {
  const hop = frameSize(sampleRate, frameMs);
  const frames: Frame[] = [];
  for (let offset = 0; offset + hop <= pcm.length; offset += hop) {
    let sum = 0;
    for (let i = offset; i < offset + hop; i++) sum += pcm[i] * pcm[i];
    const start = offset / sampleRate;
    frames.push({
      start,
      end: start + frameMs / 1000,
      energy: Math.log10(DIARIZATION_CONSTANTS.MIN_ENERGY_OFFSET + sum / hop),
    });
  }
  return frames;
}

export function median(values: number[]): number {
  return middleOf(values.slice().sort((a, b) => a - b));
}

function middleOf(sorted: ArrayLike<number>): number {
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Voice activity threshold: the median energy times `multiplier`. */
export function computeVadThreshold(
  frames: Frame[],
  multiplier: number = DIARIZATION_CONSTANTS.DEFAULT_VAD_MULTIPLIER,
): number {
  if (!frames.length) return Infinity;
  const energies = new Float64Array(frames.length);
  let hasNaN = false;
  for (let i = 0; i < frames.length; i++) {
    energies[i] = frames[i].energy;
    hasNaN ||= Number.isNaN(energies[i]);
  }
  // Typed arrays sort numerically and much faster, but place NaN differently.
  return (hasNaN ? median(Array.from(energies)) : middleOf(energies.sort())) * multiplier;
}
