import { ValidationError } from "../utils/errors";
import { validateLanguage, validatePrompt, validateSegmentLength, validateThreads } from "../utils/validation";

/**
 * Recognized whisper.cpp command options supported by this wrapper.
 */
export type IFlagTypes = {
  gen_file_txt?: boolean;
  gen_file_subtitle?: boolean;
  gen_file_vtt?: boolean;
  timestamp_size?: number;
  word_timestamps?: boolean;
  language?: string;
  no_timestamps?: boolean;
  output_file_path?: string;
  /** Number of CPU threads (`-t`), an integer >= 1. whisper.cpp defaults to min(4, cores). */
  threads?: number;
  /**
   * Initial prompt (`--prompt`): vocabulary, names or style that guide decoding,
   * for example `'Ditado em português de Angola. Luanda, Benguela, kwanzas.'`.
   */
  prompt?: string;
};

/**
 * Convert typed options into literal whisper.cpp arguments, rejecting invalid values.
 * Flag reference: https://github.com/ggerganov/whisper.cpp/blob/master/README.md?plain=1#L91
 */
export function getFlags(flags?: IFlagTypes | null): string[] {
  if (!flags) return [];
  validateThreads(flags.threads);
  validatePrompt(flags.prompt);
  validateSegmentLength(flags);
  if (flags.language !== "") validateLanguage(flags.language);
  if (flags.output_file_path != null && typeof flags.output_file_path !== "string") {
    throw new ValidationError("output_file_path must be a string");
  }
  const args: string[] = [];
  if (flags.output_file_path) args.push("-of", flags.output_file_path);
  if (flags.gen_file_txt) args.push("-otxt");
  if (flags.gen_file_subtitle) args.push("-osrt");
  if (flags.gen_file_vtt) args.push("-ovtt");
  if (flags.word_timestamps) args.push("-ml", "1");
  else if (flags.timestamp_size != null) args.push("-ml", String(flags.timestamp_size));
  if (flags.language) args.push("-l", flags.language);
  if (flags.no_timestamps) args.push("-nt");
  if (flags.threads != null) args.push("-t", String(flags.threads));
  if (flags.prompt) args.push("--prompt", flags.prompt);
  return args;
}
