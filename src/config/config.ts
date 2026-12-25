import fs from "fs";
import path from "path";
import type { IFlagTypes } from "../core/flags";
import type { IShellOptions } from "../infra/shell";
import { errorMessage } from "../utils/errors";
import { createLogger } from "../utils/logger";
import { hasParentSegment } from "../utils/paths";

const logger = createLogger("config");

export type IWhisperConfig = {
  modelName?: string;
  modelPath?: string;
  whisperOptions?: IFlagTypes;
  shellOptions?: IShellOptions;
};

const DEFAULT_CONFIG_BASENAMES = ["whisper-node.config.json", "whisper.config.json"];
const MAX_CONFIG_LENGTH = 100_000;
const MAX_PATH_LENGTH = 1000;
const MAX_MODEL_NAME_LENGTH = 100;

function findConfigPath(): string | undefined {
  const fromEnv = process.env.WHISPER_NODE_CONFIG;
  if (fromEnv) {
    const file = path.resolve(fromEnv);
    if (hasParentSegment(fromEnv) || !file.endsWith(".json") || file.length > MAX_PATH_LENGTH) {
      logger.warn("Invalid config path in WHISPER_NODE_CONFIG", { path: fromEnv, reason: "path traversal, length or extension" });
      return undefined;
    }
    if (fs.existsSync(file)) return file;
  }
  return DEFAULT_CONFIG_BASENAMES.map(name => path.resolve(name)).find(file => fs.existsSync(file));
}

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

/** Read the optional JSON configuration file. Invalid files or values are ignored with a warning. */
export function loadConfig(): IWhisperConfig {
  const configPath = findConfigPath();
  if (!configPath) return {};
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    if (raw.length > MAX_CONFIG_LENGTH) {
      logger.warn("Config file too large, ignoring", { fileSize: raw.length, limit: MAX_CONFIG_LENGTH });
      return {};
    }
    const json = JSON.parse(raw);
    const config: IWhisperConfig = {};
    if (typeof json.modelName === "string" && json.modelName.length < MAX_MODEL_NAME_LENGTH) {
      config.modelName = json.modelName.trim();
    }
    if (typeof json.modelPath === "string" && json.modelPath.length < MAX_PATH_LENGTH) {
      if (hasParentSegment(json.modelPath)) logger.warn("Invalid modelPath in config, ignoring", { modelPath: json.modelPath });
      else config.modelPath = path.normalize(json.modelPath);
    }
    if (isObject(json.whisperOptions)) config.whisperOptions = json.whisperOptions;
    if (isObject(json.shellOptions)) config.shellOptions = json.shellOptions;
    return config;
  } catch (error) {
    logger.warn("Failed to parse config", { configPath, error: errorMessage(error) });
    return {};
  }
}
