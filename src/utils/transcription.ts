/** One transcript line. `start` and `end` use the `HH:MM:SS.mmm` format. */
export type ITranscriptLine = {
  start: string;
  end: string;
  speech: string;
  speaker?: string;
};

const TRANSCRIPT_LINE = /\[([0-9:.]+)\s-->\s([0-9:.]+)\]([^\n]*)/g;

/**
 * Parse whisper.cpp console output into transcript lines. Lines have the form
 * `[HH:MM:SS.mmm --> HH:MM:SS.mmm]  text`; anything else, including empty segments, is skipped.
 */
export default function parseTranscript(output: string): ITranscriptLine[] {
  const lines: ITranscriptLine[] = [];
  for (const [, start, end, text] of (output || "").matchAll(TRANSCRIPT_LINE)) {
    const speech = text.trim();
    if (speech && /^\s/.test(text)) lines.push({ start, end, speech });
  }
  return lines;
}

/**
 * Incremental parser for native stdout: feed chunks with `push`, then call `flush` at exit.
 * Each transcript line is delivered to `onLine` as soon as its newline arrives.
 */
export function createTranscriptLineParser(onLine: (line: ITranscriptLine) => void) {
  let pending = "";
  const emit = (text: string) => parseTranscript(text).forEach(onLine);
  return {
    push(chunk: string): void {
      pending += chunk;
      const end = pending.lastIndexOf("\n") + 1;
      if (!end) return;
      emit(pending.slice(0, end));
      pending = pending.slice(end);
    },
    flush(): void {
      emit(pending);
      pending = "";
    },
  };
}

/** Heuristic: whether most lines hold a single token, as `word_timestamps` produces. */
export function looksLikeWordLevelTranscript(lines: ITranscriptLine[]): boolean {
  if (lines.length < 4) return false;
  const words = lines.filter(line => !/\s/.test(line.speech)).length;
  return words / lines.length > 0.8;
}

/** Milliseconds of an `HH:MM:SS.mmm` timestamp; 0 when it has another shape. */
export function timeToMs(time: string): number {
  const parts = time.split(":");
  if (parts.length !== 3) return 0;
  const seconds = (Number(parts[0]) || 0) * 3600 + (Number(parts[1]) || 0) * 60 + (Number(parts[2]) || 0);
  return Math.round(seconds * 1000);
}

/** Format milliseconds as `HH:MM:SS.mmm`, rounding to the nearest millisecond. */
export function msToTime(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  const seconds = Math.floor(total / 1000);
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}.${pad(total % 1000, 3)}`;
}

/** Punctuation tokens that whisper.cpp emits on their own with word timestamps. */
const PUNCTUATION = /^[.,!?;:\-–—…()\[\]{}"'`]+$/;
const SENTENCE_END = /[.!?]$/;

export type MergeOptions = {
  /** Pause that starts a new sentence. Default 600 ms. */
  maxGapMs?: number;
  /** Soft limit for the text length of one line. Default 320 characters. */
  maxCharsPerSegment?: number;
};

/** Merge per-word lines into sentences, breaking at punctuation, pauses, speaker changes and length. */
export function mergeWordLevelTranscript(lines: ITranscriptLine[], options: MergeOptions = {}): ITranscriptLine[] {
  const { maxGapMs = 600, maxCharsPerSegment = 320 } = options;
  const merged: ITranscriptLine[] = [];
  let words: string[] = [];
  let length = 0;
  let speaker: string | undefined;
  let segmentStart = 0;
  let start = lines.length ? timeToMs(lines[0].start) : 0;

  lines.forEach((line, index) => {
    const token = line.speech;
    const word = !words.length || PUNCTUATION.test(token) ? token : ` ${token}`;
    if (!words.length) segmentStart = start;
    words.push(word);
    length += word.length;
    speaker ||= line.speaker;

    const next = lines[index + 1];
    const end = timeToMs(line.end);
    if (next) start = timeToMs(next.start);
    const sentenceEnds = !next || SENTENCE_END.test(token) || length >= maxCharsPerSegment ||
      start - end > maxGapMs || (next.speaker ?? line.speaker) !== line.speaker;
    if (!sentenceEnds) return;
    merged.push({
      start: msToTime(segmentStart),
      end: msToTime(end),
      speech: words.join("").trim(),
      ...(speaker ? { speaker } : {}),
    });
    words = [];
    length = 0;
    speaker = undefined;
  });
  return merged;
}
