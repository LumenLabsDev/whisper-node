import type { ILanguageInfo } from "../utils/language";
import type { ITranscriptLine } from "../utils/transcription";
import type { IFlagTypes } from "./flags";

/** Transcription of one chunk; lines use chunk-relative timestamps. */
export interface IChunkRun {
  lines: AsyncIterable<ITranscriptLine>;
  /** Language known so far; final once `lines` is exhausted. */
  language(): ILanguageInfo | undefined;
}

/** Turns PCM chunks into transcript lines (whisper-cli process, whisper-server request, ...). */
export interface IChunkBackend {
  transcribe(pcm: Buffer, index: number, whisperOptions: IFlagTypes, signal: AbortSignal): IChunkRun;
  dispose?(): void | Promise<void>;
}
