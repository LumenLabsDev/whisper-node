import { AUDIO_CONSTANTS, SPECTRAL_CONSTANTS } from "../config/constants";
import { frameSize } from "./vad";

/** Lightweight MFCC extraction for speaker embeddings. Pure TypeScript, no native dependencies. */

const { FFT_SIZE, MEL_FILTERS, COEFFICIENTS, WINDOW_MS } = SPECTRAL_CONSTANTS;
const PRE_EMPHASIS = 0.97;

const hzToMel = (hz: number) => 2595 * Math.log10(1 + hz / 700);
const melToHz = (mel: number) => 700 * (10 ** (mel / 2595) - 1);

/** Triangular mel filters as weights over consecutive FFT bins. */
function createMelBank(sampleRate: number): { first: number; weights: Float64Array }[] {
  const maxMel = hzToMel(sampleRate / 2);
  const points = Array.from({ length: MEL_FILTERS + 2 }, (_, i) =>
    Math.floor(((FFT_SIZE + 1) * melToHz((maxMel * i) / (MEL_FILTERS + 1))) / sampleRate));
  return Array.from({ length: MEL_FILTERS }, (_, i) => {
    const [first, peak, end] = points.slice(i, i + 3);
    const weights = Float64Array.from({ length: end - first }, (_, offset) => {
      const bin = first + offset;
      return bin < peak ? offset / (peak - first) : (end - bin) / (end - peak);
    });
    return { first, weights };
  });
}

/** In-place radix-2 FFT of a fixed size over separate real/imaginary arrays, with precomputed tables. */
function createFft(size: number): (re: Float64Array, im: Float64Array) => void {
  const reversed = new Uint16Array(size);
  for (let i = 1; i < size; i++) reversed[i] = (reversed[i >> 1] >> 1) | (i & 1 ? size >> 1 : 0);
  const cos = Float64Array.from({ length: size / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / size));
  const sin = Float64Array.from({ length: size / 2 }, (_, i) => -Math.sin((2 * Math.PI * i) / size));

  return (re, im) => {
    for (let i = 0; i < size; i++) {
      const j = reversed[i];
      if (i >= j) continue;
      const real = re[i];
      const imaginary = im[i];
      re[i] = re[j];
      im[i] = im[j];
      re[j] = real;
      im[j] = imaginary;
    }
    for (let half = 1; half < size; half *= 2) {
      const stride = size / (2 * half);
      for (let start = 0; start < size; start += 2 * half) {
        for (let k = 0; k < half; k++) {
          const a = start + k;
          const b = a + half;
          const wr = cos[k * stride];
          const wi = sin[k * stride];
          const tr = re[b] * wr - im[b] * wi;
          const ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
  };
}

/**
 * Compute MFCCs (without the energy coefficient c0) for frames that start every `hopMs`.
 * Frame `i` starts at sample `i * hop`, matching `computeFrameEnergies` for the same hop.
 */
export function computeMfcc(
  pcm: Float32Array,
  sampleRate: number = AUDIO_CONSTANTS.SAMPLE_RATE,
  hopMs: number = 20,
): Float64Array[] {
  const hop = frameSize(sampleRate, hopMs);
  const windowSize = Math.min(FFT_SIZE, Math.max(hop, Math.floor((sampleRate * WINDOW_MS) / 1000)));
  const hann = Float64Array.from({ length: windowSize }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (windowSize - 1 || 1)));
  const bank = createMelBank(sampleRate);
  const dct = Array.from({ length: COEFFICIENTS }, (_, c) =>
    Float64Array.from({ length: MEL_FILTERS }, (_, m) => Math.cos((Math.PI * (c + 1) * (m + 0.5)) / MEL_FILTERS)));
  const fft = createFft(FFT_SIZE);
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  const power = [new Float64Array(FFT_SIZE / 2 + 1), new Float64Array(FFT_SIZE / 2 + 1)];
  const mel = new Float64Array(MEL_FILTERS);

  /** Window and pre-emphasize one frame; frames past the end stay silent. */
  const load = (target: Float64Array, offset: number) => {
    target.fill(0);
    const length = Math.min(windowSize, pcm.length - offset);
    let previous = offset > 0 ? pcm[offset - 1] : 0;
    for (let i = 0; i < length; i++) {
      const sample = pcm[offset + i];
      target[i] = (sample - PRE_EMPHASIS * previous) * hann[i];
      previous = sample;
    }
  };

  const toCoefficients = (spectrum: Float64Array): Float64Array => {
    for (let m = 0; m < MEL_FILTERS; m++) {
      const { first, weights } = bank[m];
      let sum = 0;
      for (let i = 0; i < weights.length; i++) sum += spectrum[first + i] * weights[i];
      mel[m] = Math.log(sum + 1e-10);
    }
    const coefficients = new Float64Array(COEFFICIENTS);
    for (let c = 0; c < COEFFICIENTS; c++) {
      let sum = 0;
      for (let m = 0; m < MEL_FILTERS; m++) sum += dct[c][m] * mel[m];
      coefficients[c] = sum;
    }
    return coefficients;
  };

  const frames = Math.floor(pcm.length / hop);
  const result: Float64Array[] = [];
  // The samples are real, so one complex FFT transforms two frames: one in each component.
  for (let frame = 0; frame < frames; frame += 2) {
    load(re, frame * hop);
    load(im, (frame + 1) * hop);
    fft(re, im);
    for (let k = 0; k <= FFT_SIZE / 2; k++) {
      const mirror = (FFT_SIZE - k) % FFT_SIZE;
      power[0][k] = ((re[k] + re[mirror]) ** 2 + (im[k] - im[mirror]) ** 2) / 4;
      power[1][k] = ((im[k] + im[mirror]) ** 2 + (re[k] - re[mirror]) ** 2) / 4;
    }
    result.push(toCoefficients(power[0]));
    if (frame + 1 < frames) result.push(toCoefficients(power[1]));
  }
  return result;
}
