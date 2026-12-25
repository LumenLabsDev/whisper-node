import { runProcess } from "../../packages/process";
import type { CppInvocation } from "../core/whisper";
import { findNativeProgram, isMissingDllExit, missingRuntimeError } from "./native";

/** Process output options. The legacy async flag is accepted; execution always returns a Promise. */
export interface IShellOptions {
  silent?: boolean;
  async?: boolean;
}

export interface IShellOutput {
  stdout: string;
  stderr: string;
}

export interface IShellRunOptions {
  /** Receives native stdout chunks as they arrive, for incremental parsing. */
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  signal?: AbortSignal;
}

/** Run whisper-cli, building it first where that is supported. */
export default async function whisperShell(
  command: CppInvocation,
  options: IShellOptions = {},
  run: IShellRunOptions = {},
): Promise<IShellOutput> {
  const silent = options.silent ?? true;
  const { binary, cwd } = await findNativeProgram("cli", { silent });
  try {
    return await runProcess(binary, command.args, { ...run, cwd, silent });
  } catch (error) {
    if (isMissingDllExit((error as { code?: number }).code)) throw missingRuntimeError(cwd);
    throw error;
  }
}
