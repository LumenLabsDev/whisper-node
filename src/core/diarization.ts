import { kmeans } from "../../packages/clustering";
import { AUDIO_CONSTANTS, DIARIZATION_CONSTANTS, SPECTRAL_CONSTANTS } from "../config/constants";
import type { ModelSelection } from "../config/options";
import { ValidationError } from "../utils/errors";
import { warnIfLarge } from "../utils/files";
import { createLogger } from "../utils/logger";
import { ITranscriptLine, timeToMs } from "../utils/transcription";
import { computeMfcc } from "./features";
import { Frame, computeFrameEnergies, computeVadThreshold, extractPCM16 } from "./vad";

const logger = createLogger("diarization");

/** Built-in diarization backends. */
export type DiarizationBackendName = "energy" | "spectral" | "tinydiarize";

/**
 * Custom diarization backend, such as a wrapper around an external model or service.
 * Receives the prepared 16 kHz mono WAV path and returns speaker segments in seconds.
 */
export interface DiarizationBackend {
  name: string;
  diarize(audioPath: string, options: DiarizationOptions): Promise<DiarizationResult>;
}

export type DiarizationOptions = {
  enabled?: boolean;
  /** `energy` (default), `spectral`, `tinydiarize`, or a custom backend object. */
  backend?: DiarizationBackendName | DiarizationBackend;
  numSpeakers?: number | null;
  frameMs?: number;
  vadThreshold?: number;
  /** Spectral backend: duration of each speaker embedding window in milliseconds. */
  segmentMs?: number;
};

export type DiarizationResult = {
  segments: { start: number; end: number; speaker: string }[];
};

type Segment = DiarizationResult["segments"][number];

const BACKEND_NAMES: readonly DiarizationBackendName[] = ["energy", "spectral", "tinydiarize"];
const LARGE_AUDIO_MB = 100;

/** Validate and return the backend named by the options. */
function resolveBackend(options: DiarizationOptions): DiarizationBackendName | DiarizationBackend {
  const backend = options.backend ?? "energy";
  if (typeof backend === "string") {
    if (BACKEND_NAMES.includes(backend)) return backend;
    throw new ValidationError(`Unknown diarization backend '${backend}'. Use ${BACKEND_NAMES.join(", ")} or a custom backend object.`);
  }
  if (typeof backend.diarize === "function") return backend;
  throw new ValidationError("A custom diarization backend must provide a diarize(audioPath, options) function");
}

/**
 * Backend to use for a call, or `undefined` when diarization is off. Validates it before any time
 * is spent on transcription, and warns when tinydiarize is used with a model not tuned for it.
 */
export function selectDiarizationBackend(
  { diarization, modelName, modelPath }: ModelSelection & { diarization?: DiarizationOptions },
): DiarizationBackendName | DiarizationBackend | undefined {
  if (!diarization?.enabled) return undefined;
  const backend = resolveBackend(diarization);
  if (backend === "tinydiarize" && !/tdrz/i.test(`${modelName ?? ""} ${modelPath ?? ""}`)) {
    logger.warn("The tinydiarize backend requires a tdrz model such as 'small.en-tdrz'; speaker turns may be missing", { modelName, modelPath });
  }
  return backend;
}

/** Validated number of speakers, capped at MAX_SPEAKERS. */
function speakerCount({ numSpeakers }: DiarizationOptions): number {
  if (numSpeakers != null && (!Number.isInteger(numSpeakers) || numSpeakers < 1)) {
    throw new ValidationError("numSpeakers must be a positive integer");
  }
  return Math.min(DIARIZATION_CONSTANTS.MAX_SPEAKERS, numSpeakers ?? DIARIZATION_CONSTANTS.DEFAULT_SPEAKERS);
}

/** Validate, copy and sort segments returned by a custom backend. */
function normalizeSegments(result: DiarizationResult, backend: string): DiarizationResult {
  if (!Array.isArray(result?.segments)) {
    throw new Error(`Diarization backend '${backend}' must return { segments: [...] }`);
  }
  const segments = result.segments.map((segment, index) => {
    const { start, end, speaker } = segment ?? ({} as Segment);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || typeof speaker !== "string" || !speaker) {
      throw new Error(`Diarization backend '${backend}' returned an invalid segment at index ${index}`);
    }
    return { start, end, speaker };
  });
  return { segments: segments.sort((a, b) => a.start - b.start || a.end - b.end) };
}

/**
 * Run the selected diarization backend on a prepared audio file.
 * The `tinydiarize` backend is applied during transcription and cannot run standalone.
 */
export async function runDiarization(audioPath: string, options: DiarizationOptions = {}): Promise<DiarizationResult> {
  const backend = resolveBackend(options);
  const speakers = speakerCount(options);
  if (backend === "tinydiarize") {
    throw new ValidationError("The tinydiarize backend runs inside whisper.cpp; use it through whisper() or transcribe()");
  }
  const name = typeof backend === "string" ? backend : backend.name || "custom";
  logger.info("Starting diarization", { backend: name, audioPath });
  const result = backend === "energy" ? await runEnergyDiarization(audioPath, speakers, options)
    : backend === "spectral" ? await runSpectralDiarization(audioPath, speakers, options)
      : normalizeSegments(await backend.diarize(audioPath, options), name);
  logger.info("Diarization completed", { backend: name, segmentCount: result.segments.length });
  return result;
}

/** Load the audio, measure frame energies and pick the voice activity threshold. */
async function detectVoice(audioPath: string, options: DiarizationOptions) {
  await warnIfLarge(audioPath, LARGE_AUDIO_MB, logger);
  const frameMs = options.frameMs ?? DIARIZATION_CONSTANTS.DEFAULT_FRAME_MS;
  const pcm = await extractPCM16(audioPath);
  const frames = computeFrameEnergies(pcm, AUDIO_CONSTANTS.SAMPLE_RATE, frameMs);
  const threshold = options.vadThreshold ?? computeVadThreshold(frames);
  logger.debug("Voice activity detection", { samples: pcm.length, frames: frames.length, threshold });
  return { pcm, frames, frameMs, threshold };
}

/** Turn labeled, chronological intervals into segments, joining neighbors of one speaker up to `maxGap` seconds apart. */
function joinIntervals(intervals: { start: number; end: number }[], labels: number[], maxGap: number): DiarizationResult {
  const segments: Segment[] = [];
  intervals.forEach(({ start, end }, index) => {
    const speaker = `S${labels[index]}`;
    const last = segments.at(-1);
    if (last?.speaker === speaker && start - last.end <= maxGap) last.end = end;
    else segments.push({ start, end, speaker });
  });
  if (!segments.length) logger.warn("No voice detected");
  return { segments };
}

/**
 * Naive, dependency-light diarization: clusters voiced frames by log-energy and its change from
 * the previous voiced frame.
 */
async function runEnergyDiarization(audioPath: string, speakers: number, options: DiarizationOptions): Promise<DiarizationResult> {
  const { frames, frameMs, threshold } = await detectVoice(audioPath, options);
  const voiced = frames.filter(frame => frame.energy >= threshold);
  if (!voiced.length) return joinIntervals([], [], 0);
  const features = voiced.map(({ energy }, i) => [energy, i > 0 ? energy - voiced[i - 1].energy : 0]);
  return joinIntervals(voiced, kmeans(features, speakers).clusters, frameMs / 1000);
}

/**
 * Spectral diarization: MFCC mean and deviation over fixed windows of voiced frames form speaker
 * embeddings, which are standardized and clustered. Labels are smoothed and numbered by first appearance.
 */
async function runSpectralDiarization(audioPath: string, speakers: number, options: DiarizationOptions): Promise<DiarizationResult> {
  const segmentMs = options.segmentMs ?? SPECTRAL_CONSTANTS.DEFAULT_SEGMENT_MS;
  if (!Number.isFinite(segmentMs) || segmentMs < (options.frameMs ?? DIARIZATION_CONSTANTS.DEFAULT_FRAME_MS)) {
    throw new ValidationError("segmentMs must be a number no smaller than frameMs");
  }
  const { pcm, frames, frameMs, threshold } = await detectVoice(audioPath, options);
  const framesPerWindow = Math.max(1, Math.round(segmentMs / frameMs));
  const mfcc = computeMfcc(pcm, AUDIO_CONSTANTS.SAMPLE_RATE, frameMs);
  const windows = embedWindows(frames, mfcc, framesPerWindow, threshold);
  if (!windows.length) return joinIntervals([], [], 0);
  standardize(windows.map(window => window.embedding));
  const { clusters } = kmeans(windows.map(window => window.embedding), speakers);
  return joinIntervals(windows, relabelByFirstAppearance(smoothLabels(clusters)), (framesPerWindow * frameMs) / 1000);
}

/** Summarize each window's voiced frames as the mean and standard deviation of their MFCCs. */
function embedWindows(frames: Frame[], mfcc: Float64Array[], framesPerWindow: number, threshold: number) {
  const dimensions = SPECTRAL_CONSTANTS.COEFFICIENTS;
  const minimumVoiced = Math.min(SPECTRAL_CONSTANTS.MIN_VOICED_FRAMES, framesPerWindow);
  const windows: { start: number; end: number; embedding: number[] }[] = [];
  for (let first = 0; first < frames.length; first += framesPerWindow) {
    const voiced: number[] = [];
    for (let i = first; i < Math.min(frames.length, first + framesPerWindow); i++) {
      if (frames[i].energy >= threshold) voiced.push(i);
    }
    if (voiced.length < minimumVoiced) continue;
    const means: number[] = [];
    const deviations: number[] = [];
    for (let d = 0; d < dimensions; d++) {
      let sum = 0;
      let squares = 0;
      for (const i of voiced) {
        sum += mfcc[i][d];
        squares += mfcc[i][d] * mfcc[i][d];
      }
      const mean = sum / voiced.length;
      means.push(mean);
      deviations.push(Math.sqrt(Math.max(0, squares / voiced.length - mean * mean)));
    }
    windows.push({ start: frames[voiced[0]].start, end: frames[voiced[voiced.length - 1]].end, embedding: [...means, ...deviations] });
  }
  return windows;
}

/** Scale every dimension to zero mean and unit deviation, so no coefficient dominates the distance. */
function standardize(points: number[][]): void {
  for (let d = 0; d < points[0].length; d++) {
    const mean = points.reduce((sum, point) => sum + point[d], 0) / points.length;
    const variance = points.reduce((sum, point) => sum + (point[d] - mean) ** 2, 0) / points.length;
    const deviation = Math.sqrt(variance) || 1;
    for (const point of points) point[d] = (point[d] - mean) / deviation;
  }
}

/** Replace isolated single-window labels that disagree with both equal neighbors. */
function smoothLabels(labels: number[]): number[] {
  return labels.map((label, i) => (i > 0 && i + 1 < labels.length && labels[i - 1] === labels[i + 1] ? labels[i - 1] : label));
}

function relabelByFirstAppearance(labels: number[]): number[] {
  const order = [...new Set(labels)];
  return labels.map(label => order.indexOf(label));
}

/** Marker whisper.cpp appends to a segment when tinydiarize predicts a speaker change after it. */
const SPEAKER_TURN_MARKER = "[SPEAKER_TURN]";

/**
 * Label transcript lines from tinydiarize speaker-turn markers and strip the markers.
 * tinydiarize detects turns, not identities: labels rotate through `numSpeakers` (default 2).
 */
export function applySpeakerTurns(
  transcript: ITranscriptLine[],
  options: DiarizationOptions = {},
  state: { current: number } = { current: 0 },
): ITranscriptLine[] {
  const speakers = speakerCount(options);
  return transcript.map(line => {
    let speech = line.speech.trimEnd();
    let turn = false;
    while (speech.endsWith(SPEAKER_TURN_MARKER)) {
      speech = speech.slice(0, -SPEAKER_TURN_MARKER.length).trimEnd();
      turn = true;
    }
    const labeled = { ...line, speech, speaker: `S${state.current % speakers}` };
    if (turn) state.current = (state.current + 1) % speakers;
    return labeled;
  });
}

/** Label each line with the first speaker segment that overlaps it. */
export function assignSpeakersToTranscript(transcript: ITranscriptLine[], { segments }: DiarizationResult): ITranscriptLine[] {
  // Built-in backends emit ordered, non-overlapping segments, which allow a binary search.
  // Custom segments may overlap or be unordered; those keep the first match in their own order.
  const ordered = segments.every((segment, index) =>
    segment.end >= segment.start && (index === 0 || segment.start >= segments[index - 1].end));

  const firstOverlap = (start: number, end: number): Segment | undefined => {
    if (!ordered) return segments.find(segment => end > segment.start && start < segment.end);
    let low = 0;
    let high = segments.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (segments[middle].end <= start) low = middle + 1;
      else high = middle;
    }
    const candidate = segments[low];
    return candidate && end > candidate.start ? candidate : undefined;
  };

  return transcript.map(line => ({
    ...line,
    speaker: firstOverlap(timeToMs(line.start) / 1000, timeToMs(line.end) / 1000)?.speaker,
  }));
}
