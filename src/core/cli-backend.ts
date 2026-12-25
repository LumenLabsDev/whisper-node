import fs from "fs";
import path from "path";
import { writeWavPCM16 } from "../../packages/audio";
import type { IOptions } from "../config/options";
import shell from "../infra/shell";
import { parseLanguageInfo } from "../utils/language";
import { createLogger } from "../utils/logger";
import { AsyncQueue } from "../utils/queue";
import { makeTempDir } from "../utils/tempfiles";
import { ITranscriptLine, createTranscriptLineParser } from "../utils/transcription";
import type { IChunkBackend } from "./backend";
import { createCppInvocation } from "./whisper";

const logger = createLogger("stream");

/** whisper.cpp logs the effective/detected language early, so its first output is enough. */
const MAX_STDERR_LENGTH = 64 * 1024;

/** Runs one whisper-cli process per chunk, delivering lines as they are printed. */
export function createCliBackend(options: IOptions, extraArgs: string[]): IChunkBackend {
  let directory: string | undefined;
  return {
    transcribe(pcm, index, whisperOptions, outerSignal) {
      let stderr = "";
      async function* lines(): AsyncGenerator<ITranscriptLine> {
        directory ??= makeTempDir("wh-stream");
        const filePath = path.join(directory, `chunk-${index}.wav`);
        // Stops the process when the consumer leaves early, without waiting for the chunk to finish.
        const stop = new AbortController();
        const queue = new AsyncQueue<ITranscriptLine>();
        const parser = createTranscriptLineParser(line => queue.push(line));
        let run: Promise<void> | undefined;
        try {
          writeWavPCM16(filePath, pcm);
          const command = await createCppInvocation({
            filePath,
            modelName: options.modelName,
            modelPath: options.modelPath,
            options: whisperOptions,
            extraArgs,
          });
          run = shell(command, options.shellOptions, {
            onStdout: parser.push,
            onStderr: chunk => { if (stderr.length < MAX_STDERR_LENGTH) stderr += chunk; },
            signal: AbortSignal.any([outerSignal, stop.signal]),
          }).then(
            output => {
              stderr = output.stderr;
              parser.flush();
              queue.close();
            },
            error => queue.close(error),
          );
          yield* queue;
        } finally {
          stop.abort();
          // Wait for the process so its WAV is no longer open when removed.
          await run;
          fs.rmSync(filePath, { force: true });
        }
      }
      return { lines: lines(), language: () => parseLanguageInfo(stderr, whisperOptions.language) };
    },
    dispose() {
      if (!directory) return;
      try {
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
      } catch (error) {
        logger.warn("Failed to remove temporary stream directory", { directory, error });
      }
    },
  };
}
