import { promises as fs } from "fs";
import type { Logger } from "./logger";

const MB = 1024 * 1024;

/** Warn about unusually large input. A missing file is reported by the read that needs it. */
export async function warnIfLarge(filePath: string, limitMB: number, logger: Logger): Promise<void> {
  const stats = await fs.stat(filePath).catch(() => undefined);
  if (stats && stats.size > limitMB * MB) {
    logger.warn("Large audio file detected, processing may use significant memory", { filePath, sizeMB: Math.round(stats.size / MB) });
  }
}
