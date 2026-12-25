import { AUDIO_CONSTANTS, STREAM_CONSTANTS } from "../config/constants";
import { IOptions, resolveOptions } from "../config/options";
import { ValidationError, WhisperNodeError, toWhisperNodeError } from "../utils/errors";
import { createLogger } from "../utils/logger";
import { AsyncQueue } from "../utils/queue";
import {
  ITranscriptLine,
  looksLikeWordLevelTranscript,
  mergeWordLevelTranscript,
  msToTime,
  timeToMs,
} from "../utils/transcription";
import type { IChunkBackend } from "./backend";
import { IChunkingOptions, StreamSource, isSilent, openPcmSource, produceChunks, resolveChunkBytes } from "./chunking";
import { createCliBackend } from "./cli-backend";
import { DiarizationOptions, applySpeakerTurns, selectDiarizationBackend } from "./diarization";
import type { IFlagTypes } from "./flags";

const logger = createLogger("stream");

export interface IStreamOptions extends IOptions, IChunkingOptions {}

/** Transcript line produced by `transcribeStream`, with timestamps relative to the stream start. */
export interface IStreamSegment extends ITranscriptLine {
  /** Zero-based index of the audio chunk that produced the line. */
  chunk: number;
  /** Language code whisper.cpp used for the chunk, when known. */
  language?: string;
}

export interface IChunkedStreamOptions extends IChunkingOptions {
  whisperOptions: IFlagTypes;
  /** Set to label tinydiarize speaker turns. */
  diarization?: DiarizationOptions;
  backend: IChunkBackend;
}

const toMs = (bytes: number) => (bytes / AUDIO_CONSTANTS.BYTES_PER_SECOND) * 1000;

/**
 * Chunk an audio source and transcribe it with `backend`, yielding lines with stream-relative
 * timestamps. Handles silence skipping, language locking, word merging and tinydiarize turns.
 */
export async function* runChunkedStream(
  source: StreamSource,
  options: IChunkedStreamOptions,
): AsyncGenerator<IStreamSegment, void, undefined> {
  const { backend, diarization } = options;
  const chunkBytes = resolveChunkBytes(options);
  const whisperOptions = { ...options.whisperOptions };
  const turns = { current: 0 };
  const label = (lines: ITranscriptLine[]) => (diarization ? applySpeakerTurns(lines, diarization, turns) : lines);

  const stop = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  const pcmSource = openPcmSource(source, options.inputFormat, signal);
  const queue = new AsyncQueue<Buffer>(STREAM_CONSTANTS.MAX_PENDING_CHUNKS);
  // A live source may never produce again, so aborting ends the queue and the producer is not awaited.
  if (signal.aborted) queue.close();
  else signal.addEventListener("abort", () => queue.close(), { once: true });
  void produceChunks(pcmSource, queue, chunkBytes, signal);
  logger.info("Starting streaming transcription", { chunkSeconds: toMs(chunkBytes) / 1000, inputFormat: options.inputFormat ?? "auto" });

  let chunk = 0;
  let offsetBytes = 0;
  try {
    for await (const pcm of queue) {
      if (signal.aborted) break;
      const index = chunk++;
      const offsetMs = toMs(offsetBytes);
      const durationMs = toMs(pcm.length);
      offsetBytes += pcm.length;
      if (options.skipSilence !== false && isSilent(pcm)) {
        logger.debug("Skipping silent chunk", { chunk: index });
        continue;
      }

      const run = backend.transcribe(pcm, index, { ...whisperOptions }, signal);
      const toSegment = (line: ITranscriptLine): IStreamSegment => {
        // whisper.cpp pads input to 30 s, so a line can end after its chunk does.
        const start = Math.min(timeToMs(line.start), durationMs);
        const end = Math.min(Math.max(timeToMs(line.end), start), durationMs);
        const language = run.language()?.code;
        return {
          ...line,
          start: msToTime(offsetMs + start),
          end: msToTime(offsetMs + end),
          chunk: index,
          ...(language ? { language } : {}),
        };
      };

      if (whisperOptions.word_timestamps) {
        const words: ITranscriptLine[] = [];
        for await (const line of run.lines) words.push(line);
        const labeled = label(words);
        yield* (looksLikeWordLevelTranscript(labeled) ? mergeWordLevelTranscript(labeled) : labeled).map(toSegment);
      } else {
        for await (const line of run.lines) yield* label([line]).map(toSegment);
      }

      const language = run.language();
      if (language) logger.debug("Chunk language", { chunk: index, ...language });
      if (options.lockLanguage !== false && language?.detected && whisperOptions.language === "auto") {
        whisperOptions.language = language.code;
        logger.info("Locked stream language", language);
      }
    }
    options.signal?.throwIfAborted();
  } catch (error) {
    if (options.signal?.aborted) throw new WhisperNodeError("Streaming transcription aborted", "ABORTED", { cause: options.signal.reason });
    throw toWhisperNodeError(error, "Streaming transcription failed");
  } finally {
    stop.abort();
    await backend.dispose?.();
    logger.info("Streaming transcription finished", { chunks: chunk });
  }
}

/**
 * Transcribe an audio stream incrementally.
 *
 * Audio is decoded to 16 kHz mono PCM, cut into chunks at quiet points and transcribed chunk by
 * chunk. Lines are yielded as whisper.cpp prints them, with timestamps offset to the start of the
 * stream. Breaking out of the loop or aborting `signal` stops decoding and the native process.
 *
 * Each chunk starts a whisper-cli process that loads the model again. For live dictation use
 * `createWhisperServer(...).transcribeStream`, which keeps the model loaded.
 *
 * Diarization supports only the `tinydiarize` backend, whose turn state carries across chunks.
 */
export async function* transcribeStream(
  source: StreamSource,
  options: IStreamOptions = {},
): AsyncGenerator<IStreamSegment, void, undefined> {
  const resolved = resolveOptions(options);
  const diarizer = selectDiarizationBackend(resolved);
  if (diarizer && diarizer !== "tinydiarize") {
    throw new ValidationError("Streaming transcription supports only the tinydiarize diarization backend");
  }
  yield* runChunkedStream(source, {
    ...options,
    whisperOptions: resolved.whisperOptions,
    diarization: diarizer ? resolved.diarization : undefined,
    backend: createCliBackend(resolved, diarizer ? ["-tdrz"] : []),
  });
}
