
import { createKWeightingFilters } from './filter.js';


// ITU-R BS.1770-4 loudness reference offset and gating thresholds
const LUFS_OFFSET   = -0.691;
const ABS_GATE_LUFS = -70;
const REL_GATE_LU   = -10;

// 4x oversampling polyphase prototype: 47-tap odd-length Blackman-windowed sinc
// Phase 0 is exact identity (samples[i]); phases 1..3 each have 12 taps over d = -5..6
const OVERSAMPLE_FACTOR = 4;
const PROTOTYPE_LENGTH  = 47;
const PROTOTYPE_CENTER  = (PROTOTYPE_LENGTH - 1) / 2;
const PHASE_TAPS        = 12;
const PHASE_OFFSET      = -5;

function buildPolyphaseTruePeakBank() {
    const cutoff    = 0.5 / OVERSAMPLE_FACTOR;
    const prototype = new Float64Array(PROTOTYPE_LENGTH);

    // Build Blackman-windowed sinc prototype at original Nyquist
    for (let i = 0; i < PROTOTYPE_LENGTH; i++) {
        const x = i - PROTOTYPE_CENTER;
        const w = 0.42
            - 0.5  * Math.cos(2 * Math.PI * i / (PROTOTYPE_LENGTH - 1))
            + 0.08 * Math.cos(4 * Math.PI * i / (PROTOTYPE_LENGTH - 1));
        prototype[i] = x === 0 ?
            2 * Math.PI * cutoff * w :
            (Math.sin(2 * Math.PI * cutoff * x) / x) * w ;
    }

    // Extract polyphase branches p = 1, 2, 3 and normalise each branch to unity DC gain
    const phases = [];
    let maxPhaseL1 = 1;

    for (let p = 1; p < OVERSAMPLE_FACTOR; p++) {
        const taps = new Float64Array(PHASE_TAPS);
        let sum = 0;
        for (let t = 0; t < PHASE_TAPS; t++) {
            const d = t + PHASE_OFFSET;
            const j = OVERSAMPLE_FACTOR * d + PROTOTYPE_CENTER - p;
            taps[t] = (j >= 0 && j < PROTOTYPE_LENGTH) ? prototype[j] : 0;
            sum += taps[t];
        }

        // Normalise DC gain to 1.0 and track L1 norm for exact Hölder skip bound
        let l1 = 0;
        for (let t = 0; t < PHASE_TAPS; t++) {
            taps[t] /= sum;
            l1 += Math.abs(taps[t]);
        }

        if (l1 > maxPhaseL1) maxPhaseL1 = l1;
        phases.push(taps);
    }

    return { phases, maxPhaseL1 };
}

const TRUE_PEAK_BANK = buildPolyphaseTruePeakBank();

// Extract an array of per-channel Float32Arrays from an AudioBuffer or single typed array
function getChannels(buffer) {
    if (typeof buffer.getChannelData === 'function') {
        const channels = new Array(buffer.numberOfChannels);
        for (let c = 0; c < buffer.numberOfChannels; c++) {
            channels[c] = buffer.getChannelData(c);
        }
        return channels;
    }
    return [buffer];
}

// ITU-R BS.1770-4 channel weighting (L/R/C = 1.0, LFE excluded on 5.1, surrounds = 1.41)
function getChannelWeight(channelIndex, numChannels) {
    if (numChannels === 6 && channelIndex === 3) return 0;
    return channelIndex < 3 ? 1.0 : 1.41;
}

// Compute per-sample K-weighted channel-summed squared energy in one allocation-free pass per channel
function computeKWeightedEnergy(channels, sampleRate) {
    const numChannels = channels.length;
    const length      = numChannels ? channels[0].length : 0;
    const energy      = new Float64Array(length);
    if (!length) return energy;

    const { shelf, highpass } = createKWeightingFilters(sampleRate);
    const [b10, b11, b12] = shelf.b;
    const [, a11, a12]    = shelf.a;
    const [b20, b21, b22] = highpass.b;
    const [, a21, a22]    = highpass.a;

    for (let c = 0; c < numChannels; c++) {
        const weight = getChannelWeight(c, numChannels);
        if (weight === 0) continue;

        const samples = channels[c];
        let s1z1 = 0, s1z2 = 0;
        let s2z1 = 0, s2z2 = 0;

        // Fused Stage 1 (pre-filter shelf) -> Stage 2 (RLB high-pass) -> weighted square accumulation
        for (let i = 0; i < length; i++) {
            const x  = samples[i];
            const y1 = b10 * x + s1z1;
            s1z1 = b11 * x - a11 * y1 + s1z2;
            s1z2 = b12 * x - a12 * y1;

            const y2 = b20 * y1 + s2z1;
            s2z1 = b21 * y1 - a21 * y2 + s2z2;
            s2z2 = b22 * y1 - a22 * y2;

            energy[i] += weight * y2 * y2;
        }
    }

    return energy;
}

// Compute mean energy over [start, end) and convert to LUFS
function rangeEnergyToLUFS(energy, start, end) {
    const count = end - start;
    if (count <= 0) return -Infinity;

    let sum = 0;
    for (let i = start; i < end; i++) sum += energy[i];
    const mean = sum / count;
    return mean > 0 ? LUFS_OFFSET + 10 * Math.log10(mean) : -Infinity;
}

// Compute ITU-R BS.1770-4 gated integrated loudness over 400ms blocks (75% overlap)
function gatedIntegratedLUFS(energy, sampleRate) {
    const length     = energy.length;
    const blockLen   = Math.max(1, Math.round(0.4 * sampleRate));
    if (length <= blockLen) return rangeEnergyToLUFS(energy, 0, length);

    const hop        = Math.max(1, Math.round(0.1 * sampleRate));
    const absGateLin = Math.pow(10, (ABS_GATE_LUFS - LUFS_OFFSET) / 10);
    const blocks     = [];

    // Compute per-block mean K-weighted power and apply -70 LUFS absolute gate
    let sum = 0;
    for (let i = 0; i < blockLen; i++) sum += energy[i];

    let pos = 0;
    while (pos + blockLen <= length) {
        const mean = sum / blockLen;
        if (mean > absGateLin) blocks.push(mean);

        const nextPos = pos + hop;
        if (nextPos + blockLen > length) break;

        // Advance running window sum incrementally in O(hop)
        const leaveEnd = Math.min(nextPos, pos + blockLen);
        for (let i = pos; i < leaveEnd; i++) sum -= energy[i];
        const enterStart = Math.max(nextPos, pos + blockLen);
        for (let i = enterStart; i < nextPos + blockLen; i++) sum += energy[i];
        pos = nextPos;
    }

    if (!blocks.length) return rangeEnergyToLUFS(energy, 0, length);

    // Compute ungated average above -70 LUFS and derive -10 LU relative threshold
    let ungatedSum = 0;
    for (let i = 0; i < blocks.length; i++) ungatedSum += blocks[i];
    const relGateLin = (ungatedSum / blocks.length) * Math.pow(10, REL_GATE_LU / 10);

    let gatedSum   = 0;
    let gatedCount = 0;
    for (let i = 0; i < blocks.length; i++) {
        if (blocks[i] > relGateLin) {
            gatedSum += blocks[i];
            gatedCount++;
        }
    }

    if (!gatedCount) return -Infinity;
    return LUFS_OFFSET + 10 * Math.log10(gatedSum / gatedCount);
}

// Compute maximum sliding-window LUFS from pre-computed K-weighted squared energy
function shortWindowLUFSFromEnergy(energy, sampleRate, windowSize = 0.4) {
    const length = energy.length;
    if (!length) return -Infinity;

    const winSamples = Math.min(length, Math.max(1, Math.round(windowSize * sampleRate)));
    if (length <= winSamples) return rangeEnergyToLUFS(energy, 0, length);

    // Slide window with 75% overlap (O(N) via incremental sum) and take max loudness
    const hop = Math.max(1, Math.round(winSamples / 4));
    let sum   = 0;
    for (let i = 0; i < winSamples; i++) sum += energy[i];
    let maxMean = sum / winSamples;

    let pos = 0;
    while (pos + winSamples <= length) {
        const nextPos = pos + hop;
        if (nextPos + winSamples > length) break;

        const leaveEnd   = Math.min(nextPos, pos + winSamples);
        for (let i = pos; i < leaveEnd; i++) sum -= energy[i];
        const enterStart = Math.max(nextPos, pos + winSamples);
        for (let i = enterStart; i < nextPos + winSamples; i++) sum += energy[i];

        const mean = sum / winSamples;
        if (mean > maxMean) maxMean = mean;
        pos = nextPos;
    }

    return maxMean > 0 ? LUFS_OFFSET + 10 * Math.log10(maxMean) : -Infinity;
}

// Compute attack-blended percussive LUFS from pre-computed K-weighted squared energy
function percussiveLUFSFromEnergy(energy, sampleRate, attackTime = 0.02) {
    const length = energy.length;
    if (!length) return -Infinity;

    // Locate maximum instantaneous K-weighted energy to anchor onset past leading silence
    let peakEnergy = 0;
    for (let i = 0; i < length; i++) {
        if (energy[i] > peakEnergy) peakEnergy = energy[i];
    }
    if (peakEnergy <= 0) return -Infinity;

    // Skip pre-roll silence below -50 dB relative to peak energy
    const onsetThreshold = peakEnergy * 1e-5;
    let onset = 0;
    while (onset < length && energy[onset] < onsetThreshold) onset++;

    const attackSamples = Math.max(1, Math.round(attackTime * sampleRate));
    const attackEnd     = Math.min(length, onset + attackSamples);
    const attackLUFS    = rangeEnergyToLUFS(energy, onset, attackEnd);
    const bodyLUFS      = gatedIntegratedLUFS(energy, sampleRate);

    if (!Number.isFinite(bodyLUFS)) return attackLUFS;
    if (!Number.isFinite(attackLUFS)) return bodyLUFS;
    return attackLUFS * 0.7 + bodyLUFS * 0.3;
}

/**
calculateShortWindowLUFS(buffer, sampleRate, windowSize = 0.4)
Calculates maximum sliding-window LUFS using exact ITU-R BS.1770-4 K-weighting
over windows of `windowSize` seconds (with 75% overlap). If the buffer is
shorter than `windowSize`, measures the full buffer.
**/
export function calculateShortWindowLUFS(buffer, sampleRate, windowSize = 0.4) {
    const channels = getChannels(buffer);
    const energy   = computeKWeightedEnergy(channels, sampleRate);
    return shortWindowLUFSFromEnergy(energy, sampleRate, windowSize);
}

/**
calculatePercussiveLUFS(buffer, sampleRate, attackTime = 0.02)
Calculates K-weighted loudness optimised for transient/sample-map material,
blending 70% attack-window LUFS (anchored at onset to skip leading silence)
with 30% BS.1770-4 gated integrated LUFS.
**/
export function calculatePercussiveLUFS(buffer, sampleRate, attackTime = 0.02) {
    const channels = getChannels(buffer);
    const energy   = computeKWeightedEnergy(channels, sampleRate);
    return percussiveLUFSFromEnergy(energy, sampleRate, attackTime);
}

/**
calculateIntegratedLUFS(buffer, sampleRate)
Calculates ITU-R BS.1770-4 gated integrated loudness (400 ms blocks, 75%
overlap, -70 LUFS absolute gate, -10 LU relative gate) across the full buffer.
**/
export function calculateIntegratedLUFS(buffer, sampleRate) {
    const channels = getChannels(buffer);
    const energy   = computeKWeightedEnergy(channels, sampleRate);
    return gatedIntegratedLUFS(energy, sampleRate);
}

/**
calculateLoudness(buffer, sampleRate, options)
Computes sliding-window LUFS (`shortWindowLUFS`), ITU-R BS.1770-4 gated
integrated LUFS (`integratedLUFS`), and attack-blended `percussiveLUFS` from a
single ITU-R BS.1770-4 K-weighting pass, avoiding redundant full-buffer filtering.

Returns `{ shortWindowLUFS, integratedLUFS, percussiveLUFS }`.
**/
export function calculateLoudness(buffer, sampleRate, options = {}) {
    const attackTime = options.attackTime ?? 0.02;
    const windowSize = options.windowSize ?? 0.4;
    const channels   = getChannels(buffer);
    const energy     = computeKWeightedEnergy(channels, sampleRate);

    return {
        shortWindowLUFS: shortWindowLUFSFromEnergy(energy, sampleRate, windowSize),
        integratedLUFS:  gatedIntegratedLUFS(energy, sampleRate),
        percussiveLUFS:  percussiveLUFSFromEnergy(energy, sampleRate, attackTime)
    };
}

/**
calculateTruePeak(buffer, sampleRate)
Calculates the exact 4x-oversampled inter-sample true peak across all channels
using a 47-tap Blackman-windowed sinc polyphase FIR filter with a lossless
Hölder-inequality skip bound for fast evaluation on long buffers.
Returns maximum absolute amplitude in linear scale.
**/
export function calculateTruePeak(buffer, sampleRate) {
    const channels = getChannels(buffer);
    const { phases, maxPhaseL1 } = TRUE_PEAK_BANK;
    const p1 = phases[0];
    const p2 = phases[1];
    const p3 = phases[2];

    let maxPeak = 0;

    // First pass: exact phase-0 sample peak across all channels establishes tight skip bound
    for (let c = 0; c < channels.length; c++) {
        const samples = channels[c];
        for (let i = 0; i < samples.length; i++) {
            const a = Math.abs(samples[i]);
            if (a > maxPeak) maxPeak = a;
        }
    }
    if (maxPeak === 0) return 0;

    // Second pass: evaluate inter-sample phases 1..3 only where inputs can mathematically beat maxPeak
    for (let c = 0; c < channels.length; c++) {
        const samples = channels[c];
        const length  = samples.length;
        let lastEval  = -1;

        for (let i = 0; i < length; i++) {
            if (Math.abs(samples[i]) <= maxPeak / maxPhaseL1) continue;

            // Sample i participates in tap windows for outputs n in [i - 6, i + 5]
            const startN = Math.max(lastEval + 1, i - (PHASE_TAPS + PHASE_OFFSET - 1));
            const endN   = Math.min(length - 1, i - PHASE_OFFSET);

            for (let n = startN; n <= endN; n++) {
                let y1 = 0, y2 = 0, y3 = 0;
                const base = n + PHASE_OFFSET;

                // Unrolled interior fast path vs boundary-checked edges
                if (base >= 0 && base + PHASE_TAPS <= length) {
                    for (let t = 0; t < PHASE_TAPS; t++) {
                        const s = samples[base + t];
                        y1 += s * p1[t];
                        y2 += s * p2[t];
                        y3 += s * p3[t];
                    }
                }
                else {
                    for (let t = 0; t < PHASE_TAPS; t++) {
                        const idx = base + t;
                        if (idx >= 0 && idx < length) {
                            const s = samples[idx];
                            y1 += s * p1[t];
                            y2 += s * p2[t];
                            y3 += s * p3[t];
                        }
                    }
                }

                const a1 = Math.abs(y1);
                const a2 = Math.abs(y2);
                const a3 = Math.abs(y3);
                if (a1 > maxPeak) maxPeak = a1;
                if (a2 > maxPeak) maxPeak = a2;
                if (a3 > maxPeak) maxPeak = a3;
            }

            if (endN > lastEval) lastEval = endN;
        }
    }

    return maxPeak;
}

/**
calculateDynamicRange(buffer, sampleRate, windowSize = 0.1, hopSize = 0.05)
Calculates the dynamic range in dB from short-term RMS windows, ignoring
near-silence (below -80 dBFS). Returns `0` for silent or constant signals.
**/
export function calculateDynamicRange(buffer, sampleRate, windowSize = 0.1, hopSize = 0.05) {
    const channels = getChannels(buffer);
    let maxRMS = 0;
    let minRMS = Infinity;

    for (let c = 0; c < channels.length; c++) {
        const samples = channels[c];
        const length  = samples.length;
        if (!length) continue;

        // Clamp window and hop so short buffers still evaluate at least one window
        const winSamples = Math.max(1, Math.min(length, Math.round(windowSize * sampleRate)));
        const hopSamples = Math.max(1, Math.round(hopSize * sampleRate));

        for (let i = 0; i <= length - winSamples; i += hopSamples) {
            let sumSquared = 0;
            for (let j = 0; j < winSamples; j++) {
                const s = samples[i + j];
                sumSquared += s * s;
            }

            const rms = Math.sqrt(sumSquared / winSamples);
            if (rms > maxRMS) maxRMS = rms;
            if (rms < minRMS && rms > 0.0001) minRMS = rms;
        }
    }

    if (maxRMS <= 0 || !Number.isFinite(minRMS) || minRMS >= maxRMS) return 0;
    return 20 * Math.log10(maxRMS / minRMS);
}

/**
detectTransients(buffer, sampleRate, sensitivity = 0.3)
Detects onset transients by finding local maxima in the normalised positive
envelope derivative above `sensitivity` (0..1), with a 30ms refractory guard.
Returns an array of sample positions.
**/
export function detectTransients(buffer, sampleRate, sensitivity = 0.3) {
    const channels = getChannels(buffer);
    if (!channels.length || channels[0].length < 3) return [];

    // Pick channel with highest total energy
    let bestChannel = channels[0];
    let maxEnergy   = 0;
    for (let c = 0; c < channels.length; c++) {
        const samples = channels[c];
        let energy = 0;
        for (let i = 0; i < samples.length; i++) energy += samples[i] * samples[i];
        if (energy > maxEnergy) {
            maxEnergy   = energy;
            bestChannel = samples;
        }
    }
    if (maxEnergy <= 0) return [];

    // Track fast-attack / moderate-release amplitude envelope
    const length      = bestChannel.length;
    const attackCoef  = Math.exp(-1 / (0.001 * sampleRate));
    const releaseCoef = Math.exp(-1 / (0.05  * sampleRate));
    const derivative  = new Float32Array(length - 1);

    let envPrev       = 0;
    let maxDerivative = 0;

    for (let i = 0; i < length; i++) {
        const a    = Math.abs(bestChannel[i]);
        const coef = a > envPrev ? attackCoef : releaseCoef;
        const env  = a + coef * (envPrev - a);

        if (i > 0) {
            const d = env - envPrev;
            derivative[i - 1] = d;
            if (d > maxDerivative) maxDerivative = d;
        }
        envPrev = env;
    }

    if (maxDerivative <= 0) return [];

    // Compare directly against sensitivity * maxDerivative without double-scaling
    const threshold     = sensitivity * maxDerivative;
    const refractoryLen = Math.max(1, Math.round(0.03 * sampleRate));
    const transients    = [];
    let lastPos         = -refractoryLen;

    for (let i = 1; i < derivative.length - 1; i++) {
        const d = derivative[i];
        if (d > threshold && d > derivative[i - 1] && d >= derivative[i + 1]) {
            if (i - lastPos >= refractoryLen) {
                transients.push(i);
                lastPos = i;
            }
            else if (transients.length && d > derivative[lastPos]) {
                // Keep the stronger peak within the same refractory window
                transients[transients.length - 1] = i;
                lastPos = i;
            }
        }
    }

    return transients;
}

/**
normalizeToLUFS(buffer, sampleRate, targetLUFS = -23)
Normalizes audio to a target LUFS loudness level, returning gain factor and
normalized buffer. Uses percussive LUFS calculation for transient material.
**/
export function normalizeToLUFS(buffer, sampleRate, targetLUFS = -23) {
    const currentLUFS = calculatePercussiveLUFS(buffer, sampleRate);
    const gainFactor  = Number.isFinite(currentLUFS) ?
        Math.pow(10, (targetLUFS - currentLUFS) / 20) :
        1 ;

    const normalizedBuffer = new AudioBuffer({
        numberOfChannels: buffer.numberOfChannels,
        length:           buffer.length,
        sampleRate
    });

    // Apply uniform gain factor across all channels
    for (let c = 0; c < buffer.numberOfChannels; c++) {
        const src = buffer.getChannelData(c);
        const dst = normalizedBuffer.getChannelData(c);
        for (let i = 0; i < src.length; i++) dst[i] = src[i] * gainFactor;
    }

    return {
        gainFactor,
        buffer:       normalizedBuffer,
        originalLUFS: currentLUFS,
        targetLUFS
    };
}

/**
normalizeWithTransientPreservation(buffer, sampleRate, targetLUFS = -23)
Normalizes audio while preserving transients by applying separate gain factors
to attack and sustain portions. Allows transients to sit 3dB hotter than sustain.
**/
export function normalizeWithTransientPreservation(buffer, sampleRate, targetLUFS = -23) {
    const transientPositions = detectTransients(buffer, sampleRate);
    const length             = buffer.length;
    const transientEnvelope  = new Float32Array(length);
    const sustainEnvelope    = new Float32Array(length).fill(1);

    // Build half-cosine masks around each detected transient (50ms window)
    const transientWindow = Math.max(1, Math.round(0.05 * sampleRate));
    for (let p = 0; p < transientPositions.length; p++) {
        const pos   = transientPositions[p];
        const start = Math.max(0, pos - Math.floor(transientWindow / 4));
        const end   = Math.min(length, pos + transientWindow);
        const span  = Math.max(1, end - start);

        for (let i = start; i < end; i++) {
            const w = Math.cos(Math.PI * (i - start) / span) * 0.5 + 0.5;
            if (w > transientEnvelope[i]) transientEnvelope[i] = w;
            if (1 - w < sustainEnvelope[i]) sustainEnvelope[i] = 1 - w;
        }
    }

    // Split signal into transient and sustain buffers
    const transientBuffer = new AudioBuffer({ numberOfChannels: buffer.numberOfChannels, length, sampleRate });
    const sustainBuffer   = new AudioBuffer({ numberOfChannels: buffer.numberOfChannels, length, sampleRate });

    for (let c = 0; c < buffer.numberOfChannels; c++) {
        const src = buffer.getChannelData(c);
        const trn = transientBuffer.getChannelData(c);
        const sus = sustainBuffer.getChannelData(c);
        for (let i = 0; i < length; i++) {
            trn[i] = src[i] * transientEnvelope[i];
            sus[i] = src[i] * sustainEnvelope[i];
        }
    }

    // Compute separate loudness targets with finite-value guards for silent splits
    const transientLUFS = calculatePercussiveLUFS(transientBuffer, sampleRate);
    const sustainLUFS   = calculateShortWindowLUFS(sustainBuffer, sampleRate);

    const transientGainFactor = Number.isFinite(transientLUFS) ?
        Math.pow(10, (targetLUFS + 3 - transientLUFS) / 20) :
        1 ;
    const sustainGainFactor   = Number.isFinite(sustainLUFS) ?
        Math.pow(10, (targetLUFS - 1 - sustainLUFS) / 20) :
        1 ;

    // Recombine scaled transient and sustain buffers
    const normalizedBuffer = new AudioBuffer({ numberOfChannels: buffer.numberOfChannels, length, sampleRate });
    for (let c = 0; c < buffer.numberOfChannels; c++) {
        const trn = transientBuffer.getChannelData(c);
        const sus = sustainBuffer.getChannelData(c);
        const dst = normalizedBuffer.getChannelData(c);
        for (let i = 0; i < length; i++) {
            dst[i] = trn[i] * transientGainFactor + sus[i] * sustainGainFactor;
        }
    }

    return {
        transientGainFactor,
        sustainGainFactor,
        buffer: normalizedBuffer,
        transientLUFS,
        sustainLUFS
    };
}
