import { resolveOptions, type IOptions } from "./config/options";
import {
  applySpeakerTurns,
  assignSpeakersToTranscript,
  runDiarization,
  selectDiarizationBackend,
} from "./core/diarization";
import { createCppInvocation } from "./core/whisper";
import shell from "./infra/shell";
import { ensureWav16kMono } from "./utils/convert";
import { ValidationError, errorMessage, toWhisperNodeError, withErrorContext } from "./utils/errors";
import { warnIfLarge } from "./utils/files";
import { parseLanguageInfo, type ILanguageInfo } from "./utils/language";
import { createLogger } from "./utils/logger";
import parseTranscript, {
  looksLikeWordLevelTranscript,
  mergeWordLevelTranscript,
  type ITranscriptLine,
} from "./utils/transcription";

const logger = createLogger("main");
const LARGE_AUDIO_MB = 2048;

/** Transcript plus metadata returned by `transcribe`. */
export interface ITranscriptionResult {
  transcript: ITranscriptLine[];
  /** Spoken language reported by whisper.cpp; undefined when native output did not include it. */
  language?: ILanguageInfo;
}

async function runTranscription(filePath: string, options?: IOptions): Promise<ITranscriptionResult> {
  await warnIfLarge(filePath, LARGE_AUDIO_MB, logger);
  const { modelName, modelPath, whisperOptions, shellOptions, diarization } = resolveOptions(options);
  const diarizer = selectDiarizationBackend({ diarization, modelName, modelPath });

  const audioPath = await withErrorContext(ensureWav16kMono(filePath), "Failed to prepare audio file");
  const command = await createCppInvocation({
    filePath: audioPath,
    modelName,
    modelPath,
    options: whisperOptions,
    extraArgs: diarizer === "tinydiarize" ? ["-tdrz"] : [],
  });
  const output = await withErrorContext(shell(command, shellOptions), "Failed to execute whisper transcription");

  const language = parseLanguageInfo(output.stderr, whisperOptions.language);
  let transcript = parseTranscript(output.stdout);
  // Speaker turns are attached to native segments, so label them before merging words.
  if (diarizer === "tinydiarize") transcript = applySpeakerTurns(transcript, diarization);
  if (looksLikeWordLevelTranscript(transcript)) transcript = mergeWordLevelTranscript(transcript);
  if (diarizer && diarizer !== "tinydiarize") {
    try {
      transcript = assignSpeakersToTranscript(transcript, await runDiarization(audioPath, diarization));
    } catch (error) {
      // The transcript is still useful without speaker labels.
      logger.warn("Diarization failed", { error: errorMessage(error) });
    }
  }
  return { transcript, ...(language ? { language } : {}) };
}

/**
 * Transcribe an audio file and return the transcript with language metadata.
 *
 * @param filePath Path to the audio file (.wav 16kHz recommended)
 * @param options Optional configuration including model selection and flags
 * @returns `{ transcript, language }`
 */
export const transcribe = async (filePath: string, options?: IOptions): Promise<ITranscriptionResult> => {
  if (!filePath || typeof filePath !== "string") throw new ValidationError("File path must be a non-empty string");
  logger.info("Starting transcription", { filePath, options });
  try {
    const result = await runTranscription(filePath, options);
    logger.info("Transcription completed successfully", {
      lineCount: result.transcript.length,
      hasSpeakers: result.transcript.some(line => line.speaker),
      language: result.language,
    });
    return result;
  } catch (cause) {
    const error = toWhisperNodeError(cause);
    logger.error("Transcription failed", { error });
    throw error;
  }
};

/**
 * Transcribe an audio file using whisper.cpp via this Node wrapper.
 *
 * @param filePath Path to the audio file (.wav 16kHz recommended)
 * @param options Optional configuration including model selection and flags
 * @returns Array of transcript lines: {start, end, speech}
 */
export const whisper = async (filePath: string, options?: IOptions): Promise<ITranscriptLine[]> =>
  (await transcribe(filePath, options)).transcript;

export default whisper;

export { configure, getRuntimeConfig } from "./config/runtime";
export { createWhisperServer } from "./core/server";
export { transcribeStream } from "./core/stream";
export { ValidationError, WhisperNodeError } from "./utils/errors";
export { parseLanguageInfo } from "./utils/language";
export { cleanupTempFiles } from "./utils/tempfiles";

export type { IOptions } from "./config/options";
export type { IRuntimeConfig } from "./config/runtime";
export type { StreamSource } from "./core/chunking";
export type {
  DiarizationBackend,
  DiarizationBackendName,
  DiarizationOptions,
  DiarizationResult,
} from "./core/diarization";
export type { IFlagTypes } from "./core/flags";
export type {
  IServerStreamOptions,
  IServerTranscription,
  ITranscribePCMOptions,
  IWhisperServer,
  IWhisperServerOptions,
} from "./core/server";
export type { IStreamOptions, IStreamSegment } from "./core/stream";
export type { IShellOptions } from "./infra/shell";
export type { ILanguageInfo } from "./utils/language";
export type { ICleanupOptions } from "./utils/tempfiles";
export type { ITranscriptLine } from "./utils/transcription";
