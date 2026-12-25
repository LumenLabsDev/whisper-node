import type { DiarizationOptions } from "../core/diarization";
import type { IFlagTypes } from "../core/flags";
import type { IShellOptions } from "../infra/shell";
import { IWhisperConfig, loadConfig } from "./config";

/** Options for `whisper` and `transcribe`. */
export interface IOptions {
  /** Name of a model in the models directory. Mutually exclusive with `modelPath`. */
  modelName?: string;
  /** Path to a ggml model file. */
  modelPath?: string;
  whisperOptions?: IFlagTypes;
  shellOptions?: IShellOptions;
  /** Optional speaker diarization. */
  diarization?: DiarizationOptions;
}

export type ModelSelection = Pick<IOptions, "modelName" | "modelPath">;

/**
 * Model chosen by the caller, otherwise the configured one. Name and path are taken from the same
 * place: a `modelPath` argument replaces a configured `modelName` instead of conflicting with it.
 */
export function resolveModelSelection(options: ModelSelection, config: IWhisperConfig): ModelSelection {
  const { modelName, modelPath } = (options.modelName ?? options.modelPath) != null ? options : config;
  return { modelName, modelPath };
}

/** Merge configuration file values with call options. API values win. */
export function resolveOptions(options: IOptions = {}): IOptions & Required<Pick<IOptions, "whisperOptions" | "shellOptions">> {
  const config = loadConfig();
  return {
    ...resolveModelSelection(options, config),
    whisperOptions: { ...config.whisperOptions, ...options.whisperOptions },
    shellOptions: { ...config.shellOptions, ...options.shellOptions },
    diarization: options.diarization,
  };
}
