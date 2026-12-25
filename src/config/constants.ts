import path from "path";

/** Model used when neither the caller nor the configuration file selects one. */
export const DEFAULT_MODEL = "base.en";

/** Bundled whisper.cpp directory, resolved from the compiled output so it works from npm installs. */
export const WHISPER_CPP_PATH = path.join(__dirname, "..", "..", "lib", "whisper.cpp");

/** Bundled models directory. */
export const MODELS_PATH = path.join(WHISPER_CPP_PATH, "models");

const SAMPLE_RATE = 16000;

/** Whisper's input format: 16 kHz mono PCM16. */
export const AUDIO_CONSTANTS = {
  SAMPLE_RATE,
  BYTES_PER_SECOND: SAMPLE_RATE * 2,
  PCM_SCALE_FACTOR: 32768,
} as const;

export const DIARIZATION_CONSTANTS = {
  DEFAULT_FRAME_MS: 20,
  DEFAULT_VAD_MULTIPLIER: 1.5,
  MIN_ENERGY_OFFSET: 1e-9,
  DEFAULT_SPEAKERS: 2,
  MAX_SPEAKERS: 6,
} as const;

/** Spectral (MFCC) diarization backend. */
export const SPECTRAL_CONSTANTS = {
  FFT_SIZE: 512,
  WINDOW_MS: 25,
  MEL_FILTERS: 26,
  COEFFICIENTS: 12,
  DEFAULT_SEGMENT_MS: 1000,
  MIN_VOICED_FRAMES: 5,
} as const;

export const STREAM_CONSTANTS = {
  DEFAULT_CHUNK_SECONDS: 30,
  MIN_CHUNK_SECONDS: 2,
  MAX_CHUNK_SECONDS: 600,
  /** Fraction at the end of each chunk searched for a quiet split point. */
  SPLIT_SEARCH_FRACTION: 0.2,
  /** Decoded chunks held in memory while whisper.cpp is busy. */
  MAX_PENDING_CHUNKS: 2,
} as const;

export const NETWORK_CONSTANTS = {
  MAX_REDIRECTS: 5,
  /** Abort a download after this long without received bytes. */
  DOWNLOAD_TIMEOUT_MS: 60_000,
} as const;
