import { promises as fs } from "fs";
import path from "path";
import { FileNotFoundError, SecurityError, ValidationError } from "../utils/errors";
import { hasParentSegment } from "../utils/paths";
import { IFlagTypes, getFlags } from "./flags";
import { resolveModelPath } from "./models";

/** Reject empty values, `..` segments and anything that is not an existing file. */
async function validateFilePath(filePath: string): Promise<string> {
  if (!filePath || typeof filePath !== "string") throw new ValidationError("File path must be a non-empty string");
  if (hasParentSegment(filePath)) throw new SecurityError("Path traversal detected in file path");
  const absolutePath = path.resolve(filePath);
  const stats = await fs.stat(absolutePath).catch(() => undefined);
  if (!stats?.isFile()) throw new FileNotFoundError(absolutePath);
  return absolutePath;
}

/** Literal whisper-cli arguments, executed without a shell. */
export interface CppInvocation {
  args: string[];
}

export interface CppInvocationParams {
  filePath: string;
  modelName?: string;
  modelPath?: string;
  options?: IFlagTypes;
  /** Internal flags added by wrapper features, such as `-tdrz`. */
  extraArgs?: string[];
}

/** Validate the input, resolve the model and build the whisper-cli arguments. */
export async function createCppInvocation({
  filePath,
  modelName,
  modelPath,
  options,
  extraArgs = [],
}: CppInvocationParams): Promise<CppInvocation> {
  const audioPath = await validateFilePath(filePath);
  return { args: [...getFlags(options), ...extraArgs, "-m", resolveModelPath(modelName, modelPath), "-f", audioPath] };
}
