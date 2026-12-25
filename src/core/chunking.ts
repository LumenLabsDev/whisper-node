import { createReadStream } from "fs";
import { decodeToPCM16 } from "../../packages/audio";
import { AUDIO_CONSTANTS, STREAM_CONSTANTS } from "../config/constants";
import { ValidationError } from "../utils/errors";
import { createLogger } from "../utils/logger";
import type { AsyncQueue } from "../utils/queue";

const logger = createLogger("chunking");

/**
 * File path, a single buffer, a Node Readable (without an encoding),
 * or any sync/async iterable of audio byte chunks.
 */
export type StreamSource = string | Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>;

type ByteSource = Iterable<Uint8Array> | AsyncIterable<Uint8Array>;

/** Chunking options shared by the CLI and server streaming modes. */
export interface IChunkingOptions {
  /**
   * Target chunk duration in seconds (default 30, range 2–600). Each chunk is cut at the
   * quietest 20 ms frame within its last 20 %, to avoid splitting words.
   */
  chunkSeconds?: number;
  /**
   * Input container/codec. Omit to let FFmpeg probe the bytes. Use `'pcm_s16le'` for raw
   * 16 kHz mono little-endian PCM16 (for example a microphone), which skips FFmpeg entirely.
   * Any other value is passed to FFmpeg as its `-f` input format.
   */
  inputFormat?: string;
  /**
   * When the language is `'auto'`, reuse the first detected language for later
   * chunks so they are decoded consistently. Default `true`.
   */
  lockLanguage?: boolean;
  /** Skip chunks that contain only digital silence instead of sending them to Whisper. Default `true`. */
  skipSilence?: boolean;
  /** Stop decoding and transcription when aborted. */
  signal?: AbortSignal;
}

const { BYTES_PER_SECOND, PCM_SCALE_FACTOR, SAMPLE_RATE } = AUDIO_CONSTANTS;
const FRAME_BYTES = BYTES_PER_SECOND / 50; // 20 ms
/** whisper.cpp rejects input shorter than 100 ms. */
export const MIN_CHUNK_BYTES = BYTES_PER_SECOND / 10;
const SILENCE_RMS = 1e-4; // about -80 dBFS

/** Mean square of PCM16 samples in `[start, end)`, normalized to [-1, 1] amplitude. */
function meanSquare(pcm: Buffer, start: number, end: number): number {
  let sum = 0;
  let count = 0;
  for (let offset = start; offset + 1 < end; offset += 2) {
    const sample = pcm.readInt16LE(offset) / PCM_SCALE_FACTOR;
    sum += sample * sample;
    count++;
  }
  return count ? sum / count : 0;
}

/**
 * Pick a split offset (in bytes, sample aligned) inside the last part of the chunk,
 * at the centre of the quietest 20 ms frame.
 */
export function findSplitOffset(pcm: Buffer, targetBytes: number): number {
  const searchBytes = Math.floor(targetBytes * STREAM_CONSTANTS.SPLIT_SEARCH_FRACTION);
  const first = Math.max(0, targetBytes - searchBytes);
  let best = targetBytes;
  let quietest = Infinity;
  for (let start = first - (first % FRAME_BYTES); start + FRAME_BYTES <= targetBytes; start += FRAME_BYTES) {
    const energy = meanSquare(pcm, start, start + FRAME_BYTES);
    if (energy < quietest) {
      quietest = energy;
      best = start + FRAME_BYTES / 2;
    }
  }
  return best - (best % 2);
}

export function isSilent(pcm: Buffer): boolean {
  for (let start = 0; start < pcm.length; start += FRAME_BYTES) {
    if (Math.sqrt(meanSquare(pcm, start, Math.min(pcm.length, start + FRAME_BYTES))) > SILENCE_RMS) return false;
  }
  return true;
}

/** Validate `chunkSeconds` and return the chunk size in bytes. */
export function resolveChunkBytes({ chunkSeconds = STREAM_CONSTANTS.DEFAULT_CHUNK_SECONDS }: IChunkingOptions): number {
  const { MIN_CHUNK_SECONDS, MAX_CHUNK_SECONDS } = STREAM_CONSTANTS;
  if (!Number.isFinite(chunkSeconds) || chunkSeconds < MIN_CHUNK_SECONDS || chunkSeconds > MAX_CHUNK_SECONDS) {
    throw new ValidationError(`chunkSeconds must be between ${MIN_CHUNK_SECONDS} and ${MAX_CHUNK_SECONDS}`);
  }
  return Math.floor(chunkSeconds * SAMPLE_RATE) * 2;
}

/**
 * Accumulates PCM in one fixed-size buffer and cuts it at quiet points. Bytes are copied on
 * arrival, so chunks never alias a caller-owned buffer, and the cost does not depend on how
 * finely the source slices its audio.
 */
export class ChunkSplitter {
  private buffer: Buffer;
  private length = 0;

  constructor(private readonly chunkBytes: number) {
    this.buffer = Buffer.allocUnsafe(chunkBytes);
  }

  /** Add audio and return the chunks it completes. */
  push(data: Uint8Array): Buffer[] {
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < data.length;) {
      const part = data.subarray(offset, offset + this.chunkBytes - this.length);
      this.buffer.set(part, this.length);
      this.length += part.length;
      offset += part.length;
      if (this.length === this.chunkBytes) chunks.push(this.split());
    }
    return chunks;
  }

  /** Whole samples left after the last cut. */
  rest(): Buffer {
    return this.buffer.subarray(0, this.length - (this.length % 2));
  }

  /** Hand over the full buffer up to the cut and carry the tail into a new one. */
  private split(): Buffer {
    const full = this.buffer;
    const cut = findSplitOffset(full, this.chunkBytes);
    this.buffer = Buffer.allocUnsafe(this.chunkBytes);
    this.length = full.copy(this.buffer, 0, cut);
    return full.subarray(0, cut);
  }
}

/** Normalize the public source union into raw PCM16 bytes, decoding with FFmpeg unless they already are. */
export function openPcmSource(source: StreamSource, inputFormat: string | undefined, signal: AbortSignal): ByteSource {
  const input = source instanceof Uint8Array ? [source] : source;
  const iterable = input as Partial<Iterable<Uint8Array> & AsyncIterable<Uint8Array>> | null | undefined;
  if (typeof input !== "string" && typeof iterable?.[Symbol.asyncIterator] !== "function" && typeof iterable?.[Symbol.iterator] !== "function") {
    throw new ValidationError("Stream source must be a file path, a buffer, a Readable or an iterable of audio bytes");
  }
  if (inputFormat !== "pcm_s16le") return decodeToPCM16(input, { inputFormat, signal });
  return typeof input === "string" ? createReadStream(input) : input;
}

/** Split PCM bytes into chunks and feed them to the queue, which ends or fails with the source. */
export async function produceChunks(
  source: ByteSource,
  queue: AsyncQueue<Buffer>,
  chunkBytes: number,
  signal: AbortSignal,
): Promise<void> {
  const splitter = new ChunkSplitter(chunkBytes);
  try {
    for await (const data of source) {
      if (signal.aborted) break;
      if (!(data instanceof Uint8Array)) {
        throw new ValidationError("Audio chunks must be Buffers or Uint8Arrays; do not set an encoding on the source stream");
      }
      for (const chunk of splitter.push(data)) await queue.put(chunk);
    }
    const rest = splitter.rest();
    if (rest.length >= MIN_CHUNK_BYTES) await queue.put(rest);
    else if (rest.length) logger.debug("Dropping trailing audio shorter than 100 ms", { bytes: rest.length });
    queue.close();
  } catch (error) {
    queue.close(error);
  }
}
