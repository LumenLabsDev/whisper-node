import { randomBytes } from "node:crypto";
import http from "node:http";
import { AUDIO_CONSTANTS } from "../config/constants";
import { ValidationError, WhisperNodeError } from "../utils/errors";
import type { ILanguageInfo } from "../utils/language";
import { ITranscriptLine, msToTime } from "../utils/transcription";

/** HTTP requests and response formats of whisper.cpp's `whisper-server`. */

/** Where a server process answers. The random `token` prefixes every route. */
export interface ServerAddress {
  port: number;
  token: string;
}

/** Segment with times in seconds. */
export interface ServerSegment {
  start: number;
  end: number;
  text: string;
}

export interface InferenceResult {
  segments?: ServerSegment[];
  detected_language_probability?: number;
  language_probabilities?: Record<string, number>;
}

const HOST = "127.0.0.1";
const CONNECTION_ERRORS = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE", "ECONNABORTED", "ERR_STREAM_PREMATURE_CLOSE"]);

/** True when a request failed because the server process went away. */
export function isConnectionError(error: unknown): boolean {
  return CONNECTION_ERRORS.has((error as NodeJS.ErrnoException).code ?? "");
}

/** Convert supported sample containers to little-endian PCM16 bytes. */
export function toPCM16Bytes(pcm: Uint8Array | Int16Array | Float32Array): Buffer {
  if (pcm instanceof Uint8Array) {
    if (pcm.byteLength % 2) throw new ValidationError("PCM16 data must contain whole 16-bit samples");
    return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  }
  if (pcm instanceof Int16Array) {
    const out = Buffer.allocUnsafe(pcm.length * 2);
    for (let i = 0; i < pcm.length; i++) out.writeInt16LE(pcm[i], i * 2);
    return out;
  }
  if (pcm instanceof Float32Array) {
    const out = Buffer.allocUnsafe(pcm.length * 2);
    for (let i = 0; i < pcm.length; i++) {
      const value = Math.max(-1, Math.min(1, pcm[i] || 0));
      out.writeInt16LE(Math.round(value * (value < 0 ? 32768 : 32767)), i * 2);
    }
    return out;
  }
  throw new ValidationError("pcm must be a Buffer, Uint8Array, Int16Array or Float32Array");
}

function multipart(fields: Record<string, string>, wav: Buffer): { body: Buffer; boundary: string } {
  let boundary: string;
  do boundary = `----whisper-node-${randomBytes(16).toString("hex")}`;
  while (Object.values(fields).some(value => value.includes(boundary)));
  const disposition = `--${boundary}\r\nContent-Disposition: form-data; name=`;
  const head = Object.entries(fields).map(([name, value]) => `${disposition}"${name}"\r\n\r\n${value}\r\n`).join("") +
    `${disposition}"file"; filename="audio.wav"\r\nContent-Type: audio/wav\r\n\r\n`;
  return { body: Buffer.concat([Buffer.from(head), wav, Buffer.from(`\r\n--${boundary}--\r\n`)]), boundary };
}

/** Status code of `/health`: 200 once the model is loaded, 0 while nothing answers. */
export function getHealth({ port, token }: ServerAddress): Promise<number> {
  return new Promise(resolve => {
    const request = http.get({ host: HOST, port, path: `/${token}/health`, agent: false, timeout: 2000 }, response => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.once("timeout", () => request.destroy(new Error("timeout")));
    request.once("error", () => resolve(0));
  });
}

const requestFailed = (message: string) => new WhisperNodeError(message, "SERVER_REQUEST_FAILED");

/** Errors are JSON objects even when a text format was requested. */
function parseResponse(status: number | undefined, text: string): InferenceResult {
  if (status !== 200) throw requestFailed(`whisper-server returned ${status}: ${text.slice(0, 300)}`);
  if (text.startsWith("WEBVTT")) return { segments: parseVtt(text) };
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw requestFailed(`whisper-server returned an unexpected response: ${text.slice(0, 300)}`);
  }
  if (json?.error !== undefined) throw requestFailed(`whisper-server error: ${String(json.error)}`);
  return json ?? {};
}

/** Send WAV audio with form `fields` to `/inference`. */
export function postInference(
  { port, token }: ServerAddress,
  fields: Record<string, string>,
  wav: Buffer,
  { agent, signal }: { agent: http.Agent; signal: AbortSignal },
): Promise<InferenceResult> {
  const { body, boundary } = multipart(fields, wav);
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: HOST,
      port,
      path: `/${token}/inference`,
      method: "POST",
      agent,
      signal,
      headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": body.length },
    }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk));
      response.once("error", reject);
      response.once("end", () => {
        try {
          resolve(parseResponse(response.statusCode, Buffer.concat(chunks).toString("utf8")));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.once("error", reject);
    request.end(body);
  });
}

const VTT_CUE = /(\d+):(\d{2}):(\d{2})\.(\d{3}) --> (\d+):(\d{2}):(\d{2})\.(\d{3})[^\n]*\n([\s\S]*?)(?=\n\s*\n|\s*$)/g;

/** Parse whisper-server WebVTT output. */
export function parseVtt(vtt: string): ServerSegment[] {
  const seconds = ([h, m, s, ms]: string[]) => Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;
  return Array.from(vtt.replace(/\r\n/g, "\n").matchAll(VTT_CUE), match => ({
    start: seconds(match.slice(1, 5)),
    end: seconds(match.slice(5, 9)),
    text: match[9].replace(/\n/g, " "),
  }));
}

/**
 * Convert segments to transcript lines shifted by `offsetMs`. whisper.cpp pads input to 30 s,
 * so times are clamped to the audio's real duration.
 */
export function toTranscript(segments: ServerSegment[] = [], audioBytes: number, offsetMs = 0): ITranscriptLine[] {
  const durationMs = (audioBytes / AUDIO_CONSTANTS.BYTES_PER_SECOND) * 1000;
  const clamp = (seconds: number) => Math.min(Math.max(Number(seconds) * 1000 || 0, 0), durationMs);
  return segments.map(segment => {
    const start = clamp(segment.start);
    return {
      start: msToTime(offsetMs + start),
      end: msToTime(offsetMs + Math.max(start, clamp(segment.end))),
      speech: String(segment.text ?? "").trim(),
    };
  }).filter(line => line.speech);
}

/** Language of a response: the requested one, or the most likely one when detection was asked for. */
export function toLanguageInfo(result: InferenceResult, requested: string): ILanguageInfo | undefined {
  if (requested !== "auto") return { code: requested, detected: false };
  const [best] = Object.entries(result.language_probabilities ?? {}).sort((a, b) => b[1] - a[1]);
  if (!best) return undefined;
  const probability = result.detected_language_probability ?? best[1];
  return { code: best[0].toLowerCase(), detected: true, ...(Number.isFinite(probability) ? { probability } : {}) };
}
