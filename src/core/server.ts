import { ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { encodeWavPCM16 } from "../../packages/audio";
import { loadConfig } from "../config/config";
import { resolveModelSelection } from "../config/options";
import { findNativeProgram, isMissingDllExit, missingRuntimeError } from "../infra/native";
import { ModelNotFoundError, ValidationError, WhisperNodeError, errorMessage } from "../utils/errors";
import type { ILanguageInfo } from "../utils/language";
import { createLogger } from "../utils/logger";
import { cleanupTempFilesOnce } from "../utils/tempfiles";
import type { ITranscriptLine } from "../utils/transcription";
import { validateInteger, validateLanguage, validatePrompt, validateSegmentLength, validateThreads } from "../utils/validation";
import type { IChunkBackend } from "./backend";
import { IChunkingOptions, MIN_CHUNK_BYTES, StreamSource, resolveChunkBytes } from "./chunking";
import { getFlags } from "./flags";
import { resolveModelPath } from "./models";
import { InferenceResult, ServerAddress, getHealth, isConnectionError, postInference, toLanguageInfo, toPCM16Bytes, toTranscript } from "./server-protocol";
import { IStreamSegment, runChunkedStream } from "./stream";

const logger = createLogger("server");

const DEFAULT_STARTUP_TIMEOUT_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RESTARTS = 5;
/** Interval between readiness checks. A check costs about a millisecond on the loopback interface. */
const HEALTH_POLL_MS = 20;
/** Consecutive 404 answers after which the port is considered taken by another program. */
const FOREIGN_ANSWERS = 5;
/** Characters of native output kept for error messages. */
const OUTPUT_TAIL_LENGTH = 8192;

/** Options for `createWhisperServer`. */
export interface IWhisperServerOptions {
  /** Model name resolved in the models directory, as for `whisper()`. */
  modelName?: string;
  /** Absolute path to a ggml model file. Mutually exclusive with `modelName`. */
  modelPath?: string;
  /** Default spoken language, such as `'pt'`, or `'auto'`. Default `'en'`, as whisper.cpp. */
  language?: string;
  /** CPU threads used by whisper.cpp (`-t`). Default: whisper.cpp's min(4, cores). */
  threads?: number;
  /** Default initial prompt (`--prompt`); a request can override it. */
  prompt?: string;
  /**
   * Beam search width (`-bs`, with the same `-bo` best-of). Default: whisper-server's greedy decoding.
   * `whisper-cli` uses 5; set 5 for the same decoding, at some extra latency.
   */
  beamSize?: number;
  /** Loopback port. Default: a free port chosen at each start. */
  port?: number;
  /** Stop the native process after this many idle milliseconds; it restarts on the next request. `0` (default) keeps it running. */
  idleTimeoutMs?: number;
  /** Maximum time to wait for the model to load. Default 60 000 ms. */
  startupTimeoutMs?: number;
  /** Maximum time for one transcription request. Default 120 000 ms. */
  requestTimeoutMs?: number;
  /** Restart the native process when it exits unexpectedly. Default `true`. */
  autoRestart?: boolean;
  /** Consecutive failed restarts before automatic restarts stop (requests still try once). Default 5. */
  maxRestarts?: number;
  /** Absolute path to a custom `whisper-server` executable. Default: the configured native root. */
  executable?: string;
  /** @internal Test hook: program and leading arguments used to launch the server. */
  launcher?: { file: string; args?: string[] };
}

/** Per-request options for `transcribePCM`. */
export interface ITranscribePCMOptions {
  /** Override the server language for this request. */
  language?: string;
  /** Override the server prompt for this request. An empty string sends no prompt. */
  prompt?: string;
  /** Split output per word, then merge into sentences (as `word_timestamps` in `whisper()`). */
  word_timestamps?: boolean;
  /** Maximum segment length in characters (`max_len`). */
  timestamp_size?: number;
  /** Added to every timestamp, for callers that keep their own stream position. */
  offsetMs?: number;
  signal?: AbortSignal;
}

/** Options for `server.transcribeStream`. Chunks are sent over HTTP; nothing is written to disk. */
export interface IServerStreamOptions extends IChunkingOptions {
  /** Language for this stream; `'auto'` detects it on the first chunk and keeps it when `lockLanguage` is on. */
  language?: string;
  prompt?: string;
  word_timestamps?: boolean;
}

export interface IServerTranscription {
  transcript: ITranscriptLine[];
  language?: ILanguageInfo;
}

export interface IWhisperServer {
  /** Port of the running process, or `undefined` while stopped. */
  readonly port: number | undefined;
  /** Process id of the running process, or `undefined` while stopped. */
  readonly pid: number | undefined;
  readonly running: boolean;
  /** Number of times the process was started after the first start (crash, idle or restart). */
  readonly restarts: number;
  /** Start the process (if needed) and wait until the model is loaded. */
  start(): Promise<void>;
  /**
   * Transcribe 16 kHz mono audio held in memory: PCM16 little-endian bytes (`Buffer`/`Uint8Array`),
   * `Int16Array` samples or `Float32Array` samples in [-1, 1].
   */
  transcribePCM(pcm: Uint8Array | Int16Array | Float32Array, options?: ITranscribePCMOptions): Promise<IServerTranscription>;
  /** Chunked streaming like `transcribeStream`, without starting a process or writing files per chunk. */
  transcribeStream(source: StreamSource, options?: IServerStreamOptions): AsyncGenerator<IStreamSegment, void, undefined>;
  /** Stop the process. Further calls reject. */
  close(): Promise<void>;
}

/** A running process. `intentional` marks an exit that we caused. */
interface Instance extends ServerAddress {
  child: ChildProcess;
  exited: Promise<void>;
  intentional: boolean;
}

/** Children still running, killed if the host process exits without calling close(). */
const live = new Set<ChildProcess>();
function track(child: ChildProcess): void {
  if (!live.size) process.once("exit", killLive);
  live.add(child);
  child.once("exit", () => {
    live.delete(child);
    if (!live.size) process.removeListener("exit", killLive);
  });
}
function killLive(): void {
  for (const child of live) child.kill();
}

/** Wait until `promise` settles, at most `ms`. Leaves no timer behind to keep the host process alive. */
function waitAtMost(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    void promise.finally(() => { clearTimeout(timer); resolve(); });
  });
}

async function freePort(): Promise<number> {
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as net.AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

const closedError = () => new WhisperNodeError("Whisper server is closed", "SERVER_CLOSED");

class WhisperServer implements IWhisperServer {
  private instance?: Instance;
  private starting?: Promise<Instance>;
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();
  private active = 0;
  private idleTimer?: NodeJS.Timeout;
  private restartTimer?: NodeJS.Timeout;
  private failures = 0;
  private starts = 0;
  private outputTail = "";
  private readonly agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

  constructor(private readonly options: IWhisperServerOptions) {}

  get port() { return this.instance?.port; }
  get pid() { return this.instance?.child.pid; }
  get running() { return !!this.instance; }
  get restarts() { return Math.max(0, this.starts - 1); }

  async start(): Promise<void> {
    await this.ensure();
  }

  /** The running process, starting one if needed. Concurrent callers share the same start. */
  private async ensure(): Promise<Instance> {
    if (this.closed) throw closedError();
    if (this.instance) return this.instance;
    this.starting ??= this.launch().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private async launch(): Promise<Instance> {
    clearTimeout(this.restartTimer);
    const { launcher, executable, modelName, modelPath, port } = this.options;
    const model = resolveModelPath(modelName, modelPath);
    if (!existsSync(model)) throw new ModelNotFoundError(model);
    const native = launcher ? { binary: launcher.file, cwd: undefined }
      : executable ? { binary: executable, cwd: path.dirname(executable) }
        : await findNativeProgram("server");
    // Another program can take a free port before the server binds it; a fixed port is tried once.
    for (let attempts = port ? 1 : 3; ; attempts--) {
      if (this.closed) throw closedError();
      try {
        const instance = await this.spawnInstance(native, model, port ?? await freePort());
        this.instance = instance;
        this.starts++;
        void instance.exited.then(() => this.onExit(instance));
        logger.info("Whisper server ready", { port: instance.port, pid: instance.child.pid, model });
        this.scheduleIdle();
        return instance;
      } catch (error) {
        if (attempts <= 1 || (error as WhisperNodeError).code !== "SERVER_PORT_CONFLICT") throw error;
      }
    }
  }

  /** Start one process and wait until its model is loaded. The process is gone if this rejects. */
  private async spawnInstance(native: { binary: string; cwd?: string }, model: string, port: number): Promise<Instance> {
    const { launcher, language = "en", threads, prompt, beamSize } = this.options;
    // A random request path makes every route unguessable to other local programs and web pages,
    // and proves that the process answering on the port is ours.
    const token = randomBytes(16).toString("hex");
    const args = [
      ...(launcher?.args ?? []),
      "-m", model,
      "--host", "127.0.0.1",
      "--port", String(port),
      "--request-path", `/${token}`,
      ...getFlags({ language, threads, prompt }),
      ...(beamSize ? ["-bs", String(beamSize), "-bo", String(beamSize)] : []),
    ];
    this.outputTail = "";
    const child = spawn(native.binary, args, {
      cwd: native.cwd, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"],
    });
    const keepTail = (data: Buffer) => { this.outputTail = (this.outputTail + data.toString("utf8")).slice(-OUTPUT_TAIL_LENGTH); };
    child.stdout?.on("data", keepTail);
    child.stderr?.on("data", keepTail);
    let spawnError: Error | undefined;
    let running = true;
    const exited = new Promise<void>(resolve => {
      const settle = () => { running = false; resolve(); };
      child.once("error", error => { spawnError = error; settle(); });
      child.once("exit", settle);
    });
    if (child.pid) track(child);
    const instance: Instance = { child, port, token, exited, intentional: false };
    try {
      await this.waitReady(instance, () => running);
      return instance;
    } catch (error) {
      child.kill();
      await exited;
      if (spawnError) throw new WhisperNodeError(`Failed to start whisper-server (${native.binary}): ${spawnError.message}`, "SERVER_START_FAILED", { cause: spawnError });
      if (isMissingDllExit(child.exitCode)) throw missingRuntimeError(native.cwd ?? path.dirname(native.binary));
      throw error;
    }
  }

  private async waitReady(instance: Instance, isRunning: () => boolean): Promise<void> {
    const timeoutMs = this.options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    for (let foreign = 0; Date.now() < deadline;) {
      if (this.closed) throw closedError();
      if (!isRunning()) {
        const output = this.outputTail.trim().split("\n").slice(-3).join(" ");
        throw new WhisperNodeError(`whisper-server exited during startup (${instance.child.exitCode}): ${output}`, "SERVER_START_FAILED");
      }
      const status = await getHealth(instance);
      if (status === 200) return;
      // Something else answers on this port: the request path is unknown to it.
      if (status === 404 && ++foreign >= FOREIGN_ANSWERS) {
        throw new WhisperNodeError("Another program is using the server port", "SERVER_PORT_CONFLICT");
      }
      await waitAtMost(instance.exited, HEALTH_POLL_MS);
    }
    throw new WhisperNodeError(`whisper-server did not become ready within ${timeoutMs} ms`, "SERVER_START_TIMEOUT");
  }

  private onExit(instance: Instance): void {
    if (this.instance === instance) this.instance = undefined;
    if (instance.intentional || this.closed) return;
    logger.warn("whisper-server exited unexpectedly", { pid: instance.child.pid, output: this.outputTail.slice(-500) });
    this.scheduleRestart();
  }

  /**
   * Restart with exponential backoff. `failures` resets only after a successful request, so a
   * process that loads and then crashes repeatedly also stops after `maxRestarts` attempts.
   */
  private scheduleRestart(): void {
    if (this.closed || this.options.autoRestart === false) return;
    if (this.failures >= (this.options.maxRestarts ?? DEFAULT_MAX_RESTARTS)) {
      logger.error("whisper-server keeps failing; automatic restarts stopped until the next request", { failures: this.failures });
      return;
    }
    const backoff = Math.min(30_000, 250 * 2 ** this.failures);
    this.failures++;
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      if (this.closed || this.instance || this.starting) return;
      this.ensure().catch(error => {
        logger.error("Failed to restart whisper-server", { error: errorMessage(error), failures: this.failures });
        this.scheduleRestart();
      });
    }, backoff);
    this.restartTimer.unref();
  }

  private scheduleIdle(): void {
    clearTimeout(this.idleTimer);
    const { idleTimeoutMs } = this.options;
    if (!idleTimeoutMs || this.active || !this.instance) return;
    this.idleTimer = setTimeout(() => { if (!this.active) void this.stop("idle"); }, idleTimeoutMs);
    this.idleTimer.unref();
  }

  private async stop(reason: string): Promise<void> {
    const { instance } = this;
    if (!instance) return;
    instance.intentional = true;
    this.instance = undefined;
    logger.info("Stopping whisper-server", { reason, pid: instance.child.pid });
    instance.child.kill();
    await waitAtMost(instance.exited, 5000);
  }

  /** Serialize requests: whisper-server decodes one at a time, and timeouts should not count queue time. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Send one request, retrying once on a fresh process if the current one dies under it. */
  private async infer(fields: Record<string, string>, wav: Buffer, callerSignal?: AbortSignal): Promise<InferenceResult> {
    callerSignal?.throwIfAborted();
    clearTimeout(this.idleTimer);
    this.active++;
    try {
      for (let retried = false; ; retried = true) {
        const instance = await this.ensure();
        const timeout = AbortSignal.timeout(this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
        const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
        try {
          const result = await postInference(instance, fields, wav, { agent: this.agent, signal });
          this.failures = 0;
          return result;
        } catch (error) {
          if (retried || !isConnectionError(error) || signal.aborted || this.closed) throw error;
          await waitAtMost(instance.exited, 2000);
          const { exitCode, signalCode } = instance.child;
          if (exitCode === null && signalCode === null) throw error;
          if (this.instance === instance) this.instance = undefined;
          logger.warn("Retrying request after whisper-server exit", { error: errorMessage(error) });
        }
      }
    } finally {
      this.active--;
      this.scheduleIdle();
    }
  }

  async transcribePCM(pcm: Uint8Array | Int16Array | Float32Array, options: ITranscribePCMOptions = {}): Promise<IServerTranscription> {
    validateLanguage(options.language);
    validatePrompt(options.prompt);
    validateSegmentLength(options);
    if (options.offsetMs != null && (!Number.isFinite(options.offsetMs) || options.offsetMs < 0)) {
      throw new ValidationError("offsetMs must be a non-negative number");
    }
    const bytes = toPCM16Bytes(pcm);
    if (this.closed) throw closedError();
    if (bytes.length < MIN_CHUNK_BYTES) return { transcript: [] };

    const language = (options.language ?? this.options.language ?? "en").toLowerCase();
    const prompt = options.prompt ?? this.options.prompt;
    const maxLength = options.word_timestamps ? 1 : options.timestamp_size;
    const result = await this.enqueue(() => this.infer({
      // verbose_json adds per-word timing work (about +90 % per request in our measurements), but it is
      // the only format that reports the detected language. VTT keeps segment timestamps at plain-JSON cost.
      response_format: language === "auto" ? "verbose_json" : "vtt",
      language,
      ...(prompt ? { prompt } : {}),
      ...(maxLength != null ? { max_len: String(maxLength) } : {}),
    }, encodeWavPCM16(bytes), options.signal));

    const detected = toLanguageInfo(result, language);
    return {
      transcript: toTranscript(result.segments, bytes.length, options.offsetMs),
      ...(detected ? { language: detected } : {}),
    };
  }

  /** Chunk backend that sends each chunk to this server. */
  private readonly chunkBackend: IChunkBackend = {
    transcribe: (pcm, _index, { language, prompt, word_timestamps }, signal) => {
      let detected: ILanguageInfo | undefined;
      const request = async () => {
        const result = await this.transcribePCM(pcm, { language, prompt, word_timestamps, signal });
        detected = result.language;
        return result.transcript;
      };
      async function* lines() { yield* await request(); }
      return { lines: lines(), language: () => detected };
    },
  };

  transcribeStream(source: StreamSource, options: IServerStreamOptions = {}): AsyncGenerator<IStreamSegment, void, undefined> {
    resolveChunkBytes(options);
    validateLanguage(options.language);
    validatePrompt(options.prompt);
    const { prompt, word_timestamps } = options;
    const language = options.language ?? this.options.language ?? "en";
    return runChunkedStream(source, { ...options, whisperOptions: { language, prompt, word_timestamps }, backend: this.chunkBackend });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idleTimer);
    clearTimeout(this.restartTimer);
    await this.starting?.catch(() => {});
    await this.stop("close");
    this.agent.destroy();
  }
}

function validateServerOptions(options: IWhisperServerOptions): void {
  validateLanguage(options.language);
  validateThreads(options.threads);
  validatePrompt(options.prompt);
  validateInteger("beamSize", options.beamSize, 1, 16);
  validateInteger("port", options.port, 1, 65535);
  validateInteger("idleTimeoutMs", options.idleTimeoutMs, 0);
  validateInteger("startupTimeoutMs", options.startupTimeoutMs, 1);
  validateInteger("requestTimeoutMs", options.requestTimeoutMs, 1);
  validateInteger("maxRestarts", options.maxRestarts, 0);
  if (options.executable != null && (typeof options.executable !== "string" || !path.isAbsolute(options.executable))) {
    throw new ValidationError("executable must be an absolute path");
  }
}

/**
 * Start a persistent `whisper-server` on 127.0.0.1 that keeps the model loaded between requests,
 * for live dictation. Audio is sent from memory over HTTP; no audio is written to disk.
 * Resolves once the model is loaded. Call `close()` when done.
 */
export async function createWhisperServer(options: IWhisperServerOptions = {}): Promise<IWhisperServer> {
  if (!options || typeof options !== "object") throw new ValidationError("createWhisperServer expects an options object");
  validateServerOptions(options);
  // Server mode writes no audio, but startup is where stale chunks from crashed CLI streams are purged.
  cleanupTempFilesOnce();
  const server = new WhisperServer({ ...options, ...resolveModelSelection(options, loadConfig()) });
  await server.start();
  return server;
}
