import { existsSync } from "fs";
import path from "path";
import { DEFAULT_MODEL } from "../config/constants";
import { modelsPath } from "../config/runtime";
import { ModelNotFoundError, ValidationError } from "../utils/errors";
import { createLogger } from "../utils/logger";

const logger = createLogger("models");

/**
 * Map of supported model names to their ggml filenames from whisper.cpp.
 * Reference: https://github.com/ggerganov/whisper.cpp/#more-audio-samples
 */
export const MODELS_LIST = {
  tiny: "ggml-tiny.bin",
  "tiny-q5_1": "ggml-tiny-q5_1.bin",
  "tiny-q8_0": "ggml-tiny-q8_0.bin",
  "tiny.en": "ggml-tiny.en.bin",
  "tiny.en-q5_1": "ggml-tiny.en-q5_1.bin",
  "tiny.en-q8_0": "ggml-tiny.en-q8_0.bin",

  base: "ggml-base.bin",
  "base-q5_1": "ggml-base-q5_1.bin",
  "base-q8_0": "ggml-base-q8_0.bin",
  "base.en": "ggml-base.en.bin",
  "base.en-q5_1": "ggml-base.en-q5_1.bin",
  "base.en-q8_0": "ggml-base.en-q8_0.bin",

  small: "ggml-small.bin",
  "small-q5_1": "ggml-small-q5_1.bin",
  "small-q8_0": "ggml-small-q8_0.bin",
  "small.en": "ggml-small.en.bin",
  "small.en-q5_1": "ggml-small.en-q5_1.bin",
  "small.en-q8_0": "ggml-small.en-q8_0.bin",
  "small.en-tdrz": "ggml-small.en-tdrz.bin",

  medium: "ggml-medium.bin",
  "medium-q5_0": "ggml-medium-q5_0.bin",
  "medium-q8_0": "ggml-medium-q8_0.bin",
  "medium.en": "ggml-medium.en.bin",
  "medium.en-q5_0": "ggml-medium.en-q5_0.bin",
  "medium.en-q8_0": "ggml-medium.en-q8_0.bin",

  large: "ggml-large.bin",
  "large-v1": "ggml-large-v1.bin",
  "large-v2": "ggml-large-v2.bin",
  "large-v2-q5_0": "ggml-large-v2-q5_0.bin",
  "large-v2-q8_0": "ggml-large-v2-q8_0.bin",
  "large-v3": "ggml-large-v3.bin",
  "large-v3-q5_0": "ggml-large-v3-q5_0.bin",
  "large-v3-turbo": "ggml-large-v3-turbo.bin",
  "large-v3-turbo-q5_0": "ggml-large-v3-turbo-q5_0.bin",
  "large-v3-turbo-q8_0": "ggml-large-v3-turbo-q8_0.bin",
};

const FILE_BY_ALIAS = new Map(Object.entries(MODELS_LIST).map(([name, file]) => [name.toLowerCase(), file]));

/**
 * Resolve the model file for a name or a custom path. Names resolve inside the models directory
 * and must exist there; `modelPath` is returned as given.
 */
export function resolveModelPath(modelName?: string | null, modelPath?: string | null): string {
  if (modelName && modelPath) throw new ValidationError("Submit a modelName OR a modelPath. NOT BOTH!");
  if (modelPath) return modelPath;
  if (!modelName) logger.info("No model specified, using default", { defaultModel: DEFAULT_MODEL });

  const name = String(modelName || DEFAULT_MODEL).trim();
  if (/[\\/]/.test(name) || name.includes("..")) {
    throw new ValidationError("modelName must not contain path separators. Use modelPath for custom model files.");
  }
  // Try the name as written first: normalizing turns "base-q5_1" into "base.q5.1".
  const normalized = name.replace(/[\s_-]+/g, ".").toLowerCase();
  const directory = modelsPath();
  const known = FILE_BY_ALIAS.get(name.toLowerCase()) ?? FILE_BY_ALIAS.get(normalized);
  const candidates = known
    ? [known]
    : [...(normalized.endsWith(".bin") ? [name] : []), `ggml-${name}.bin`, `ggml-${normalized}.bin`];
  const found = candidates.map(file => path.join(directory, file)).find(file => existsSync(file));
  if (found) return found;
  throw new ModelNotFoundError(known ? name : `${name}. Available: ${Object.keys(MODELS_LIST).join(", ")}`);
}
