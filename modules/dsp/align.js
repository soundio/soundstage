
import ceilPower2 from './ceil-power-2.js';


const TWO_PI = 2 * Math.PI;

// Total cross-correlation lag search span in fundamental wavelengths (symmetric +/- ANALYSIS_WAVELENGTHS / 2)
export const ANALYSIS_WAVELENGTHS = 4;


/* --- Internal signal & math helpers --- */

// Wrap an angle in radians into (-PI, PI]
function wrapPi(angle) {
    let a = (angle + Math.PI) % TWO_PI;
    if (a <= 0) a += TWO_PI;
    return a - Math.PI;
}

// Parabolic 3-point interpolation offset in [-0.5, 0.5] around a discrete extremum
function parabolicOffset(yPrev, yCurr, yNext) {
    const denom = yPrev - 2 * yCurr + yNext;
    if (Math.abs(denom) < 1e-18) return 0;
    const delta = 0.5 * (yPrev - yNext) / denom;
    return delta < -0.5 ? -0.5 : delta > 0.5 ? 0.5 : delta;
}

// Convert linear correlation r in [-1, 1] into 50/50 mix energy loss in dB (0 dB at r = +1)
export function correlationToMixDb(r) {
    const ratio = (1 + r) * 0.5;
    return ratio > 1e-9 ? 10 * Math.log10(ratio) : -90;
}

// Extract a mono Float32Array (optionally capped to `maxSamples`) from an AudioBuffer or TypedArray
function toMono(buffer, maxSamples = Infinity) {
    if (typeof buffer.getChannelData !== 'function') {
        return buffer.length > maxSamples ? buffer.subarray(0, maxSamples) : buffer;
    }

    const numChannels = buffer.numberOfChannels;
    const length      = Math.min(buffer.length, maxSamples);
    if (numChannels === 1) {
        const ch0 = buffer.getChannelData(0);
        return ch0.length > length ? ch0.subarray(0, length) : ch0;
    }

    const mono  = new Float32Array(length);
    const scale = 1 / numChannels;

    // Average all channels into mono while tracking per-channel energy
    let maxChanEnergy = 0;
    let bestChannel   = 0;
    for (let c = 0; c < numChannels; c++) {
        const ch = buffer.getChannelData(c);
        let energy = 0;
        for (let i = 0; i < length; i++) {
            const s = ch[i];
            mono[i] += s * scale;
            energy  += s * s;
        }
        if (energy > maxChanEnergy) {
            maxChanEnergy = energy;
            bestChannel   = c;
        }
    }

    // Guard against inverted-polarity stereo pairs cancelling out in the mono sum
    let monoEnergy = 0;
    for (let i = 0; i < length; i++) monoEnergy += mono[i] * mono[i];
    if (maxChanEnergy > 0 && monoEnergy < maxChanEnergy * 0.1) {
        const best = buffer.getChannelData(bestChannel);
        return best.length > length ? best.subarray(0, length) : best;
    }

    return mono;
}

// In-place iterative radix-2 Cooley-Tukey FFT (inverse = true computes scaled IFFT)
function fftRadix2(re, im, inverse = false) {
    const n = re.length;

    // Bit-reversal permutation
    for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
            const tr = re[i]; re[i] = re[j]; re[j] = tr;
            const ti = im[i]; im[i] = im[j]; im[j] = ti;
        }
    }

    // Iterative butterfly stages (zero heap allocations inside loops)
    const sign = inverse ? 1 : -1;
    for (let len = 2; len <= n; len <<= 1) {
        const half  = len >> 1;
        const angle = sign * TWO_PI / len;
        const wRe   = Math.cos(angle);
        const wIm   = Math.sin(angle);

        for (let i = 0; i < n; i += len) {
            let curRe = 1;
            let curIm = 0;
            for (let j = 0; j < half; j++) {
                const u = i + j;
                const v = u + half;
                const tRe = curRe * re[v] - curIm * im[v];
                const tIm = curRe * im[v] + curIm * re[v];

                re[v] = re[u] - tRe;
                im[v] = im[u] - tIm;
                re[u] += tRe;
                im[u] += tIm;

                // Advance twiddle factor phasor
                const nextRe = curRe * wRe - curIm * wIm;
                curIm = curRe * wIm + curIm * wRe;
                curRe = nextRe;
            }
        }
    }

    // Scale output by 1/N on inverse transform
    if (inverse) {
        const invN = 1 / n;
        for (let i = 0; i < n; i++) {
            re[i] *= invN;
            im[i] *= invN;
        }
    }
}

// Extract a zero-padded slice of `samples` starting at fractional sample position `start`
function readSliceLinear(samples, start, length, rate = 1) {
    const out = new Float64Array(length);
    const max = samples.length - 1;
    if (max < 0) return out;

    for (let i = 0; i < length; i++) {
        const pos = start + i * rate;
        if (pos < 0 || pos > max) continue;
        const idx  = Math.floor(pos);
        const frac = pos - idx;
        const s0   = samples[idx];
        const s1   = idx < max ? samples[idx + 1] : 0;
        out[i] = s0 + frac * (s1 - s0);
    }

    return out;
}


/* --- 1. Onset detection --- */

/**
detectOnset(buffer, sampleRate, options)
Finds the initial attack peak and rolls back to the `footDb` crossing below
that peak, bridging brief intra-cycle zero crossings while ignoring earlier
isolated clicks, then snaps gently to a preceding zero crossing.

Options:
- `maxSearch` (default `1.0` s): search horizon from the start of the buffer
- `windowMs` (default `1.0` ms): short RMS envelope window width
- `anchorDb` (default `-12` dB): threshold below peak RMS defining the initial attack zone
- `footDb` (default `-36` dB): pre-roll gate level below the first attack peak

Returns `{ onsetIndex, onsetTime, anchorIndex, anchorTime, attackTime, preRoll, peakAmp }`.
**/
export function detectOnset(buffer, sampleRate, options = {}) {
    const maxSearch  = options.maxSearch ?? 1.0;
    const windowMs   = options.windowMs  ?? 1.0;
    const anchorDb   = options.anchorDb  ?? -12;
    const footDb     = options.footDb    ?? -36;

    // Only downmix up to the search horizon so long recordings don't waste time on the tail
    const horizon    = Math.max(1, Math.round(maxSearch * sampleRate));
    const samples    = toMono(buffer, horizon);
    const searchLen  = Math.min(samples.length, horizon);
    const winLen     = Math.max(4, Math.round(windowMs * sampleRate / 1000));
    const hopLen     = Math.max(1, winLen >> 2);

    // Measure peak amplitude over search window (bail out cleanly on pure silence)
    let peakAmp = 0;
    for (let i = 0; i < searchLen; i++) {
        const a = Math.abs(samples[i]);
        if (a > peakAmp) peakAmp = a;
    }
    if (peakAmp === 0) {
        return { onsetIndex: 0, onsetTime: 0, anchorIndex: 0, anchorTime: 0, attackTime: 0, preRoll: 0, peakAmp: 0 };
    }

    // Build short-window RMS envelope across the search region to locate the initial attack
    const frameCount = Math.max(1, Math.floor((searchLen - winLen) / hopLen) + 1);
    const rmsEnv     = new Float64Array(frameCount);
    let maxRms       = 0;

    for (let f = 0; f < frameCount; f++) {
        const start = f * hopLen;
        const end   = Math.min(searchLen, start + winLen);
        let sumSq   = 0;
        for (let i = start; i < end; i++) sumSq += samples[i] * samples[i];
        const rms = Math.sqrt(sumSq / Math.max(1, end - start));
        rmsEnv[f] = rms;
        if (rms > maxRms) maxRms = rms;
    }

    // Find first frame reaching anchorDb below peak RMS, avoiding late resonance swells
    const anchorThresh = maxRms * Math.pow(10, anchorDb / 20);
    let riseFrame = 0;
    while (riseFrame < frameCount - 1 && rmsEnv[riseFrame] < anchorThresh) riseFrame++;

    // Follow the initial attack forward to its first crest (stopping after a >3 dB drop)
    const peakHorizonFrames = Math.max(1, Math.round(0.15 * sampleRate / hopLen));
    const peakEndFrame      = Math.min(frameCount - 1, riseFrame + peakHorizonFrames);
    let peakFrame           = riseFrame;
    let peakRms             = rmsEnv[riseFrame];

    for (let f = riseFrame + 1; f <= peakEndFrame; f++) {
        if (rmsEnv[f] >= peakRms) {
            peakRms   = rmsEnv[f];
            peakFrame = f;
        }
        else if (rmsEnv[f] < peakRms * 0.707) {
            break;
        }
    }

    // Locate the true sample-level peak inside the first attack crest
    const crestStart = Math.max(0, riseFrame * hopLen);
    const crestEnd   = Math.min(searchLen, peakFrame * hopLen + winLen);
    let firstPeakIdx = crestStart;
    let firstPeakAmp = 0;
    for (let i = crestStart; i < crestEnd; i++) {
        const a = Math.abs(samples[i]);
        if (a > firstPeakAmp) {
            firstPeakAmp = a;
            firstPeakIdx = i;
        }
    }

    // Roll back from the first peak to the footDb crossing (bridging intra-cycle zero crossings)
    const footThresh = Math.max(firstPeakAmp * Math.pow(10, footDb / 20), 1e-6);
    const quietHold  = Math.max(1, Math.round(0.020 * sampleRate));
    let onsetIndex   = firstPeakIdx;
    let quietCount   = 0;

    for (let i = firstPeakIdx; i >= 0; i--) {
        if (Math.abs(samples[i]) >= footThresh) {
            onsetIndex = i;
            quietCount = 0;
        }
        else if (++quietCount >= quietHold) {
            break;
        }
    }

    // Snap backward up to 0.5 ms to the sample closest to a zero crossing so trimming never clicks
    const maxSnap = Math.max(1, Math.round(0.0005 * sampleRate));
    const snapMin = Math.max(0, onsetIndex - maxSnap);
    if (onsetIndex > 0) {
        for (let i = onsetIndex; i > snapMin; i--) {
            if ((samples[i - 1] <= 0 && samples[i] >= 0) || (samples[i - 1] >= 0 && samples[i] <= 0)) {
                onsetIndex = Math.abs(samples[i - 1]) <= Math.abs(samples[i]) ? i - 1 : i;
                break;
            }
        }
    }

    const onsetTime  = onsetIndex / sampleRate;
    const anchorTime = firstPeakIdx / sampleRate;

    return {
        onsetIndex,
        onsetTime,
        anchorIndex: firstPeakIdx,
        anchorTime,
        attackTime: Math.max(0, anchorTime - onsetTime),
        preRoll:    onsetTime,
        peakAmp
    };
}


/* --- 2. Fine pitch detection (FFT-accelerated YIN CMNDF) --- */

/**
detectPitch(buffer, sampleRate, nominalFrequency, options)
Measures the fundamental frequency of a sample using FFT-accelerated YIN
(cumulative mean normalised difference function) with parabolic sub-sample lag
interpolation.

When `nominalFrequency` is supplied, the lag search is bounded around
`nominalFrequency` (±`searchSemitones`, default `1.5`), preventing octave errors
on bass strings while still returning a YIN `clarity` score (0..1) that
distinguishes pitched tones from unpitched drums/percussion.

Returns `{ frequency, cents, clarity, isPitched, periodSamples }`.
**/
export function detectPitch(buffer, sampleRate, nominalFrequency = null, options = {}) {
    const samples         = toMono(buffer);
    const startTime       = options.startTime       ?? 0;
    const searchSemitones = options.searchSemitones ?? 1.5;
    const clarityMin      = options.clarityThreshold ?? 0.65;
    const minFreqGlobal   = options.minFrequency    ?? 25;
    const maxFreqGlobal   = options.maxFrequency    ?? 4200;

    // Bound search frequency range around nominalFrequency when available
    let fMin = minFreqGlobal;
    let fMax = maxFreqGlobal;
    if (typeof nominalFrequency === 'number' && nominalFrequency > 0) {
        const ratio = Math.pow(2, searchSemitones / 12);
        fMin = Math.max(16, nominalFrequency / ratio);
        fMax = Math.min(sampleRate * 0.45, nominalFrequency * ratio);
    }

    const tauMin = Math.max(2, Math.floor(sampleRate / fMax));
    const tauMax = Math.ceil(sampleRate / fMin);

    // Wait briefly past the initial broadband hammer/mallet transient before measuring pitch
    const settleSec   = nominalFrequency > 0 ? Math.min(0.06, 1.5 / nominalFrequency) : 0.015;
    const startSample = Math.min(
        Math.max(0, Math.round((startTime + settleSec) * sampleRate)),
        Math.max(0, samples.length - 2 * tauMax - 4)
    );

    // Choose integration window W >= max(2 * tauMax, 2048) clamped to remaining buffer
    const available = samples.length - startSample;
    const maxTauFit = Math.min(tauMax, Math.floor(available / 2) - 1);
    if (maxTauFit <= tauMin + 1) {
        return { frequency: nominalFrequency || 0, cents: 0, clarity: 0, isPitched: false, periodSamples: 0 };
    }

    const W = Math.min(available - maxTauFit, Math.max(maxTauFit * 2, 2048));
    const totalLen = W + maxTauFit;

    // Compute prefix sums of x[i]^2 for exact O(1) window energy at every lag tau
    const sqPrefix = new Float64Array(totalLen + 1);
    for (let i = 0; i < totalLen; i++) {
        const s = samples[startSample + i];
        sqPrefix[i + 1] = sqPrefix[i] + s * s;
    }

    const energy0 = sqPrefix[W];
    if (energy0 <= 1e-12) {
        return { frequency: nominalFrequency || 0, cents: 0, clarity: 0, isPitched: false, periodSamples: 0 };
    }

    // Compute cross-term R(tau) = sum_{j=0}^{W-1} x[j] * x[j + tau] via single radix-2 FFT
    const fftLen = ceilPower2(totalLen + W);
    const reA    = new Float64Array(fftLen);
    const imA    = new Float64Array(fftLen);
    const reB    = new Float64Array(fftLen);
    const imB    = new Float64Array(fftLen);

    for (let i = 0; i < W; i++)        reA[i] = samples[startSample + i];
    for (let i = 0; i < totalLen; i++) reB[i] = samples[startSample + i];

    fftRadix2(reA, imA, false);
    fftRadix2(reB, imB, false);

    // Multiply conj(A) * B so IFFT[tau] = sum_j a[j] * b[j + tau]
    for (let i = 0; i < fftLen; i++) {
        const r = reA[i] * reB[i] + imA[i] * imB[i];
        const m = reA[i] * imB[i] - imA[i] * reB[i];
        reA[i] = r;
        imA[i] = m;
    }
    fftRadix2(reA, imA, true);

    // Build YIN difference function d(tau) and cumulative mean normalised d'(tau)
    const cmndf  = new Float64Array(maxTauFit + 1);
    cmndf[0]     = 1;
    let runSum   = 0;

    for (let tau = 1; tau <= maxTauFit; tau++) {
        const energyTau = sqPrefix[tau + W] - sqPrefix[tau];
        const diff      = Math.max(0, energy0 + energyTau - 2 * reA[tau]);
        runSum += diff;
        cmndf[tau] = runSum > 1e-18 ? diff * tau / runSum : 1;
    }

    // Locate deepest minimum inside [tauMin, maxTauFit]
    let bestTau = tauMin;
    let bestVal = cmndf[tauMin];
    for (let tau = tauMin + 1; tau <= maxTauFit; tau++) {
        if (cmndf[tau] < bestVal) {
            bestVal = cmndf[tau];
            bestTau = tau;
        }
    }

    // Reject boundary hits (a genuine pitch must be an interior local minimum, not a slope hitting the search wall)
    const isInterior = bestTau > tauMin && bestTau < maxTauFit;

    // Refine lag with 3-point parabolic interpolation around the discrete minimum
    const refinedTau = isInterior ?
        bestTau + parabolicOffset(cmndf[bestTau - 1], cmndf[bestTau], cmndf[bestTau + 1]) :
        bestTau ;

    const frequency = sampleRate / refinedTau;
    const clarity   = Math.max(0, Math.min(1, 1 - bestVal));
    const isPitched = isInterior && clarity >= clarityMin;
    const cents     = (nominalFrequency > 0) ? 1200 * Math.log2(frequency / nominalFrequency) : 0;

    return {
        frequency,
        cents,
        clarity,
        isPitched,
        periodSamples: refinedTau
    };
}


/* --- 3. Canonical fundamental phase measurement --- */

/**
measureFundamentalPhase(buffer, sampleRate, frequency, referenceTime, options)
Measures the fundamental phase angle `phase` in `(-PI, PI]` at `frequency`,
projected back to `referenceTime`, using a Hann-windowed single-frequency DFT
starting slightly past the initial attack transient.

Also computes `deltaTime` in `(-T/2, T/2]`: the time offset adjustment that
aligns the fundamental to `targetPhase` (default `-PI/2`, i.e. a positive-going
zero crossing `sin(2*PI*f*t)`).

Returns `{ phase, deltaTime, strength, amplitude }`.
**/
export function measureFundamentalPhase(buffer, sampleRate, frequency, referenceTime = 0, options = {}) {
    const samples     = toMono(buffer);
    const cycles      = options.cycles      ?? 12;
    const targetPhase = options.targetPhase ?? -Math.PI / 2;

    if (!(frequency > 0) || !samples.length) {
        return { phase: 0, deltaTime: 0, strength: 0, amplitude: 0 };
    }

    // Skip the brief broadband strike transient, then unwrap measured phase back to referenceTime
    const periodSec   = 1 / frequency;
    const settleSec   = options.settleTime ?? Math.min(0.025, 1.5 * periodSec);
    const measureSec  = referenceTime + settleSec;
    const startSample = Math.round(measureSec * sampleRate);
    const exactStart  = startSample / sampleRate;

    const desiredLen = Math.round(cycles * sampleRate / frequency);
    const length     = Math.min(samples.length - startSample, Math.max(32, desiredLen));
    if (length < 16 || startSample >= samples.length) {
        return { phase: 0, deltaTime: 0, strength: 0, amplitude: 0 };
    }

    // Evaluate Hann-windowed complex DFT at exact frequency f
    const omega = TWO_PI * frequency / sampleRate;
    let re      = 0;
    let im      = 0;
    let winSum  = 0;
    let winSq   = 0;

    for (let n = 0; n < length; n++) {
        const w = 0.5 * (1 - Math.cos(TWO_PI * n / (length - 1)));
        const x = samples[startSample + n] * w;
        const a = omega * n;
        re     += x * Math.cos(a);
        im     -= x * Math.sin(a);
        winSum += w;
        winSq  += x * x;
    }

    const mag       = Math.hypot(re, im);
    const amplitude = winSum > 0 ? (2 * mag) / winSum : 0;
    const rmsWin    = Math.sqrt(winSq / Math.max(1, length));
    // Ratio of fundamental amplitude to local RMS (high for pure fundamentals, lower for rich harmonics)
    const strength  = rmsWin > 1e-9 ? Math.min(1, (amplitude * Math.SQRT1_2) / rmsWin) : 0;

    // Project phase from exactStart back to referenceTime
    const phaseAtMeasure = Math.atan2(im, re);
    const phaseAtRef     = wrapPi(phaseAtMeasure - TWO_PI * frequency * (exactStart - referenceTime));
    const deltaPhase     = wrapPi(targetPhase - phaseAtRef);
    const deltaTime      = deltaPhase / (TWO_PI * frequency);

    return {
        phase: phaseAtRef,
        deltaTime,
        strength,
        amplitude
    };
}


/* --- 4. FFT normalised cross-correlation for pairwise lag alignment --- */

/**
crossCorrelateLag(refBuffer, targetBuffer, sampleRate, options)
Slides `targetBuffer` relative to `refBuffer` over `lag in [-maxLagSeconds, +maxLagSeconds]`
to find the exact sub-sample offset adjustment `lagSeconds` that maximises
normalised cross-correlation.

Sign convention: adding `lagSeconds` to `target`'s playback offset aligns
`target` to `ref` (i.e. `target(t + lagSeconds)` matches `ref(t)`).

Options:
- `refStart` (default `0` s): analysis window start in `refBuffer`
- `targetStart` (default `0` s): analysis window start in `targetBuffer`
- `windowSeconds` (default `0.06` s): correlation window duration
- `maxLagSeconds` (default `0.008` s): maximum absolute lag searched
- `refRate` / `targetRate` (default `1`): optional resampling rates (for key crossfade scoring)

Returns `{ lagSamples, lagSeconds, correlationBefore, correlationAfter, mixDbBefore, mixDbAfter }`.
**/
export function crossCorrelateLag(refBuffer, targetBuffer, sampleRate, options = {}) {
    const refMono       = toMono(refBuffer);
    const targetMono    = toMono(targetBuffer);
    const refStart      = (options.refStart      ?? 0) * sampleRate;
    const targetStart   = (options.targetStart   ?? 0) * sampleRate;
    const refRate       = options.refRate        ?? 1;
    const targetRate    = options.targetRate     ?? 1;
    const windowSeconds = options.windowSeconds  ?? 0.06;
    const maxLagSeconds = options.maxLagSeconds  ?? 0.008;
    const lagPenalty    = options.lagPenalty     ?? 0;
    const periodSeconds = options.periodSeconds  ?? 0;

    const winLen = Math.max(32, Math.round(windowSeconds * sampleRate));
    const maxLag = Math.min(winLen - 16, Math.max(1, Math.round(maxLagSeconds * sampleRate)));

    // Extract reference slice `a[0..winLen-1]` and padded target slice `b` covering [-maxLag, +maxLag]
    const a = readSliceLinear(refMono,    refStart,                       winLen,              refRate);
    const b = readSliceLinear(targetMono, targetStart - maxLag * targetRate, winLen + 2 * maxLag, targetRate);

    // Remove DC offset from both slices so slow baseline drift doesn't skew correlation
    let meanA = 0, meanB = 0;
    for (let i = 0; i < a.length; i++) meanA += a[i];
    for (let i = 0; i < b.length; i++) meanB += b[i];
    meanA /= a.length;
    meanB /= b.length;
    for (let i = 0; i < a.length; i++) a[i] -= meanA;
    for (let i = 0; i < b.length; i++) b[i] -= meanB;

    // Precompute energy of `a` and prefix energies of `b` for exact local normalisation
    let energyA = 0;
    for (let i = 0; i < winLen; i++) energyA += a[i] * a[i];

    const prefixB = new Float64Array(b.length + 1);
    for (let i = 0; i < b.length; i++) prefixB[i + 1] = prefixB[i] + b[i] * b[i];

    if (energyA <= 1e-18 || prefixB[b.length] <= 1e-18) {
        return {
            lagSamples: 0, lagSeconds: 0,
            correlationBefore: 0, correlationAfter: 0,
            mixDbBefore: -3, mixDbAfter: -3
        };
    }

    // FFT cross-correlation: IFFT(conj(FFT(a)) * FFT(b))[k] = sum_n a[n] * b[n + k]
    // Since b[0] starts at (targetStart - maxLag), index k = maxLag + lag corresponds to lag!
    const fftLen = ceilPower2(a.length + b.length);
    const reA    = new Float64Array(fftLen);
    const imA    = new Float64Array(fftLen);
    const reB    = new Float64Array(fftLen);
    const imB    = new Float64Array(fftLen);

    reA.set(a);
    reB.set(b);
    fftRadix2(reA, imA, false);
    fftRadix2(reB, imB, false);

    for (let i = 0; i < fftLen; i++) {
        const r = reA[i] * reB[i] + imA[i] * imB[i];
        const m = reA[i] * imB[i] - imA[i] * reB[i];
        reA[i] = r;
        imA[i] = m;
    }
    fftRadix2(reA, imA, true);

    // Evaluate normalised Pearson correlation r(lag) across lag in [-maxLag, +maxLag]
    const totalLags = 2 * maxLag + 1;
    const normCorr  = new Float64Array(totalLags);
    let bestIdx     = maxLag;
    let bestScore   = -2;

    for (let k = 0; k < totalLags; k++) {
        const energyB = prefixB[k + winLen] - prefixB[k];
        const denom   = Math.sqrt(energyA * energyB);
        const r       = denom > 1e-18 ? Math.max(-1, Math.min(1, reA[k] / denom)) : 0;
        normCorr[k]   = r;

        // Free phase search inside +/-0.5T; require meaningful r gain to jump extra cycles
        let score = r;
        if (lagPenalty > 0 && periodSeconds > 0) {
            const absLagSec = Math.abs(k - maxLag) / sampleRate;
            if (absLagSec > 0.5 * periodSeconds) {
                score -= lagPenalty * ((absLagSec - 0.5 * periodSeconds) / periodSeconds);
            }
        }
        if (score > bestScore) {
            bestScore = score;
            bestIdx   = k;
        }
    }

    const bestR = normCorr[bestIdx];

    // Parabolic sub-sample refinement around the discrete correlation maximum
    const delta = (bestIdx > 0 && bestIdx < totalLags - 1) ?
        parabolicOffset(normCorr[bestIdx - 1], normCorr[bestIdx], normCorr[bestIdx + 1]) :
        0 ;

    const lagSamples        = (bestIdx - maxLag) + delta;
    const lagSeconds        = lagSamples / sampleRate;
    const correlationBefore = normCorr[maxLag];
    const correlationAfter  = bestR;

    return {
        lagSamples,
        lagSeconds,
        correlationBefore,
        correlationAfter,
        mixDbBefore: correlationToMixDb(correlationBefore),
        mixDbAfter:  correlationToMixDb(correlationAfter)
    };
}


/* --- 5. Full sample-map overlap analysis & hybrid phase alignment --- */

// Extract [lo, hi] envelope from a 1-, 2-, or 4-element range array
function rangeBounds(range, fallbackLo, fallbackHi) {
    if (!range || !range.length) return [fallbackLo, fallbackHi];
    if (range.length === 1) return [range[0], range[0]];
    return [Math.min(range[0], range[range.length - 1]), Math.max(range[0], range[range.length - 1])];
}

// Return true if two closed intervals [a0, a1] and [b0, b1] intersect
function rangesIntersect(a0, a1, b0, b1) {
    return a0 <= b1 && b0 <= a1;
}

/**
regionsOverlap(a, b)
Returns `true` when sample map regions `a` and `b` overlap in both `noterange`
and `gainrange` (i.e. can sound simultaneously on at least one note & velocity).
**/
export function regionsOverlap(a, b) {
    const [nLoA, nHiA] = rangeBounds(a.noterange, 0, 127);
    const [nLoB, nHiB] = rangeBounds(b.noterange, 0, 127);
    if (!rangesIntersect(nLoA, nHiA, nLoB, nHiB)) return false;

    const [gLoA, gHiA] = rangeBounds(a.gainrange, 0, 1);
    const [gLoB, gHiB] = rangeBounds(b.gainrange, 0, 1);
    return rangesIntersect(gLoA, gHiA, gLoB, gHiB);
}

// Compute normalised zero-lag correlation of two slices at given start times and playback rates
function measurePairCorrelation(monoA, monoB, sr, startA, startB, rateA, rateB, windowSeconds) {
    const winLen = Math.max(32, Math.round(windowSeconds * sr));
    const a      = readSliceLinear(monoA, startA * sr, winLen, rateA);
    const b      = readSliceLinear(monoB, startB * sr, winLen, rateB);

    let dot = 0, eA = 0, eB = 0;
    for (let i = 0; i < winLen; i++) {
        dot += a[i] * b[i];
        eA  += a[i] * a[i];
        eB  += b[i] * b[i];
    }
    const denom = Math.sqrt(eA * eB);
    return denom > 1e-18 ? Math.max(-1, Math.min(1, dot / denom)) : 0;
}

/**
alignSampleMapRegions(regions, options)
Performs hybrid multi-stage onset & phase alignment across a sample map's regions:

1. **Per-region analysis**: Detects each region's attack onset (`detectOnset`),
   fine fundamental frequency & periodicity (`detectPitch`), and fundamental
   phase (`measureFundamentalPhase`).
2. **Same-pitch velocity stacks (`gainrange` overlaps)**: Orders layers by
   velocity (`gainrange` midpoint) and chains FFT normalised cross-correlation
   outward from the loudest/anchor layer across adjacent overlapping neighbours.
   A correlation-improvement gate prevents overfitting noise/cymbals.
3. **Across-pitch key zones (`noterange` overlaps)**: Chains adjacent pitched
   stacks from low to high via resampled broadband cross-correlation at their
   midpoint pitch `sqrt(fA * fB)` (aligning fundamental and upper harmonics
   simultaneously without cycle frustration on a 1D keyboard). Disconnected
   pitched stacks fall back to canonical fundamental phase (`-PI/2`).
4. **Non-negative offset resolution**: Resolves any negative group shift by
   wrapping pitched stacks forward by `+T` (keeping exact phase lock without
   undoing alignment) or shifting percussive stacks tightly to `offset >= 0`.

Each input region must provide `{ buffer, frequency?, noterange?, gainrange? }`.

Returns `{ regions: AlignmentEntry[], pairs: PairReport[], summary }`.
**/
export function alignSampleMapRegions(regions, options = {}) {
    const maxDrumLag       = options.maxDrumLag          ?? 0.004;
    const drumWindow       = options.drumWindow          ?? 0.045;
    const wavelengths      = options.analysisWavelengths ?? ANALYSIS_WAVELENGTHS;
    const pitchCycles      = options.pitchCycles         ?? 14;
    const targetPhase      = options.targetPhase         ?? -Math.PI / 2;
    const minPhaseStrength = options.minPhaseStrength    ?? 0.15;
    const minCorrelation   = options.minCorrelation      ?? 0.25;
    const minImprovement   = options.minImprovement      ?? 0.03;
    const lagPenalty       = wavelengths > 1 ? 0.08 : 0;

    // Stage 1: Per-region mono extraction, onset detection, fine pitch, and fundamental phase
    const entries = regions.map((region, index) => {
        const buffer = region.buffer;
        if (!buffer) {
            return { index, groupId: -1, region, mono: null, sampleRate: 0, onset: null, pitch: null, phase: null, offset: 0 };
        }

        const sampleRate = buffer.sampleRate || options.sampleRate || 48000;
        const mono       = toMono(buffer);
        const onset      = detectOnset(mono, sampleRate, options);
        const pitch      = detectPitch(mono, sampleRate, region.frequency, { startTime: onset.onsetTime });
        const useFreq    = pitch.isPitched ? pitch.frequency : null;
        const phase      = useFreq ?
            measureFundamentalPhase(mono, sampleRate, useFreq, onset.onsetTime, { targetPhase }) :
            null ;

        return {
            index,
            groupId: -1,
            region,
            mono,
            sampleRate,
            onset,
            pitch,
            phase,
            offset: onset.onsetTime
        };
    });

    // Stage 2: Group regions sharing the same nominal pitch (within 25 cents) & overlapping noterange
    const groups  = [];
    const visited = new Uint8Array(entries.length);

    for (let i = 0; i < entries.length; i++) {
        if (visited[i] || !entries[i].mono) continue;

        const groupId = groups.length;
        const group   = [entries[i]];
        entries[i].groupId = groupId;
        visited[i] = 1;

        const [nLoA, nHiA] = rangeBounds(entries[i].region.noterange, 0, 127);
        const freqA = entries[i].region.frequency;

        for (let j = i + 1; j < entries.length; j++) {
            if (visited[j] || !entries[j].mono) continue;

            const [nLoB, nHiB] = rangeBounds(entries[j].region.noterange, 0, 127);
            const freqB = entries[j].region.frequency;
            const sameFreq = (freqA > 0 && freqB > 0) ?
                Math.abs(1200 * Math.log2(freqB / freqA)) < 25 :
                (!freqA && !freqB) ;

            if (sameFreq && rangesIntersect(nLoA, nHiA, nLoB, nHiB)) {
                entries[j].groupId = groupId;
                group.push(entries[j]);
                visited[j] = 1;
            }
        }

        // Order stack from softest to loudest by gainrange midpoint (fallback: attack peak)
        group.sort((a, b) => {
            const [ga0, ga1] = rangeBounds(a.region.gainrange, 0, 1);
            const [gb0, gb1] = rangeBounds(b.region.gainrange, 0, 1);
            const diff = (ga0 + ga1) - (gb0 + gb1);
            return Math.abs(diff) > 1e-6 ? diff : a.onset.peakAmp - b.onset.peakAmp;
        });

        // Pick highest-SNR layer in the stack as internal anchor
        let refIdx = 0;
        for (let k = 1; k < group.length; k++) {
            if (group[k].onset.peakAmp > group[refIdx].onset.peakAmp) refIdx = k;
        }

        // Fall back to the highest-clarity pitched layer in the stack when loud hammer thump masks ref
        const ref = group[refIdx];
        let pitchedEntry = (ref.pitch && ref.pitch.isPitched && ref.pitch.frequency > 0) ? ref : null;
        if (!pitchedEntry) {
            for (let k = 0; k < group.length; k++) {
                const p = group[k].pitch;
                if (p && p.isPitched && p.frequency > 0 && (!pitchedEntry || p.clarity > pitchedEntry.pitch.clarity)) {
                    pitchedEntry = group[k];
                }
            }
        }
        const isPitched = Boolean(pitchedEntry);
        const refFreq   = isPitched ? pitchedEntry.pitch.frequency : (ref.region.frequency || 0);
        const periodSec = isPitched ? 1 / refFreq : 0;

        // Compute stack-wide noterange envelope for cross-pitch chaining
        let noteLo = Infinity, noteHi = -Infinity;
        for (let k = 0; k < group.length; k++) {
            const [lo, hi] = rangeBounds(group[k].region.noterange, 0, 127);
            if (lo < noteLo) noteLo = lo;
            if (hi > noteHi) noteHi = hi;
        }

        groups.push({ id: groupId, entries: group, ref, refIdx, isPitched, refFreq, periodSec, noteLo, noteHi });
    }

    // Align every same-pitch velocity stack internally by chaining outward from refIdx
    for (let g = 0; g < groups.length; g++) {
        const { entries: group, refIdx, isPitched, periodSec } = groups[g];
        const maxLagSeconds = isPitched ? 0.5 * wavelengths * periodSec : maxDrumLag;
        const windowSeconds = isPitched ?
            Math.max(0.05, Math.min(0.45, Math.max(pitchCycles, wavelengths * 2) * periodSec)) :
            drumWindow ;

        group[refIdx].offset = group[refIdx].onset.onsetTime;

        // Helper aligning `target` against its already-aligned adjacent neighbour `anchor`
        const alignAdjacent = (anchor, target) => {
            const corr = crossCorrelateLag(anchor.mono, target.mono, target.sampleRate, {
                refStart:      anchor.offset,
                targetStart:   target.onset.onsetTime,
                windowSeconds,
                maxLagSeconds,
                lagPenalty:    isPitched ? lagPenalty : 0,
                periodSeconds: isPitched ? periodSec : 0
            });

            // Only apply lag shift when correlation is genuinely strong and improved (avoids noise overfitting)
            if (corr.correlationAfter >= minCorrelation && corr.correlationAfter > corr.correlationBefore + minImprovement) {
                target.offset = target.onset.onsetTime + corr.lagSeconds;
            }
            else {
                target.offset = target.onset.onsetTime;
            }
        };

        // Chain downward (refIdx - 1 .. 0) and upward (refIdx + 1 .. n - 1) across adjacent velocity layers
        for (let k = refIdx - 1; k >= 0; k--) alignAdjacent(group[k + 1], group[k]);
        for (let k = refIdx + 1; k < group.length; k++) alignAdjacent(group[k - 1], group[k]);
    }

    // Stage 3: Align pitched stacks across key-range overlaps via 1D resampled broadband chains
    const pitchedGroups = groups
        .filter((g) => g.isPitched && g.refFreq > 0)
        .sort((a, b) => a.refFreq - b.refFreq);

    const keyChains = [];
    let currentChain = [];

    for (let i = 0; i < pitchedGroups.length; i++) {
        const cur  = pitchedGroups[i];
        const prev = i > 0 ? pitchedGroups[i - 1] : null;
        const overlapsPrev = Boolean(
            prev &&
            cur.ref.sampleRate === prev.ref.sampleRate &&
            rangesIntersect(prev.noteLo, prev.noteHi, cur.noteLo, cur.noteHi)
        );

        // If cur overlaps prev in noterange, align cur's reference to prev's reference at midpoint pitch
        let linkedToPrev = false;
        if (overlapsPrev) {
            const fMid       = Math.sqrt(prev.refFreq * cur.refFreq);
            const prevRate   = fMid / prev.refFreq;
            const curRate    = fMid / cur.refFreq;
            const maxLagSec  = 0.5 * wavelengths / fMid;
            const winSeconds = Math.max(0.05, Math.min(0.45, Math.max(10, wavelengths * 2) / fMid));

            const corr = crossCorrelateLag(prev.ref.mono, cur.ref.mono, cur.ref.sampleRate, {
                refStart:      prev.ref.offset,
                targetStart:   cur.ref.offset,
                refRate:       prevRate,
                targetRate:    curRate,
                windowSeconds: winSeconds,
                maxLagSeconds: maxLagSec,
                lagPenalty,
                periodSeconds: 1 / fMid
            });

            // Convert midpoint-time lag into cur's native buffer time and rigidly shift the whole cur stack
            if (corr.correlationAfter >= minCorrelation * 0.75 && corr.correlationAfter > corr.correlationBefore + minImprovement) {
                const shiftCur = corr.lagSeconds * curRate;
                for (let k = 0; k < cur.entries.length; k++) {
                    cur.entries[k].offset += shiftCur;
                }
                linkedToPrev = true;
            }
        }

        if (linkedToPrev) {
            currentChain.push(cur);
        }
        else {
            // Start a fresh chain when disconnected or when cross-key correlation was too weak to lock
            if (currentChain.length) keyChains.push(currentChain);
            currentChain = [cur];

            if (!overlapsPrev && cur.ref.phase && cur.ref.phase.strength >= minPhaseStrength) {
                const shift = cur.ref.phase.deltaTime;
                if (Math.abs(shift) <= 0.010) {
                    for (let k = 0; k < cur.entries.length; k++) cur.entries[k].offset += shift;
                }
            }
        }
    }
    if (currentChain.length) keyChains.push(currentChain);

    // Shift each connected key-chain by a uniform cycle count (+addCycles / refFreq) so every offset >= 0
    // Preserves exact pitch-scaled staggered alignment across both velocity stacks and key crossfades
    for (let c = 0; c < keyChains.length; c++) {
        const chain = keyChains[c];
        let minCycles = 0;
        for (let g = 0; g < chain.length; g++) {
            const grp = chain[g];
            for (let k = 0; k < grp.entries.length; k++) {
                const cycles = grp.entries[k].offset * grp.refFreq;
                if (cycles < minCycles) minCycles = cycles;
            }
        }
        if (minCycles < 0) {
            const addCycles = -minCycles;
            for (let g = 0; g < chain.length; g++) {
                const grp    = chain[g];
                const addSec = addCycles / grp.refFreq;
                for (let k = 0; k < grp.entries.length; k++) grp.entries[k].offset += addSec;
            }
        }
    }

    // Stage 4: Ensure unpitched/percussive stacks also have offset >= 0 while preserving mutual alignment
    for (let g = 0; g < groups.length; g++) {
        const grp = groups[g];
        let minOffset = Infinity;
        for (let k = 0; k < grp.entries.length; k++) {
            if (grp.entries[k].offset < minOffset) minOffset = grp.entries[k].offset;
        }
        if (minOffset < 0) {
            for (let k = 0; k < grp.entries.length; k++) grp.entries[k].offset -= minOffset;
        }
        for (let k = 0; k < grp.entries.length; k++) {
            if (grp.entries[k].offset < 1e-9) grp.entries[k].offset = 0;
        }
    }

    // Build pair diagnostics for every actually overlapping (noterange AND gainrange) pair
    const pairs = [];
    for (let i = 0; i < entries.length; i++) {
        const a = entries[i];
        if (!a.mono) continue;
        const [nLoA, nHiA] = rangeBounds(a.region.noterange, 0, 127);
        const [gLoA, gHiA] = rangeBounds(a.region.gainrange, 0, 1);

        for (let j = i + 1; j < entries.length; j++) {
            const b = entries[j];
            if (!b.mono || a.sampleRate !== b.sampleRate) continue;
            const [nLoB, nHiB] = rangeBounds(b.region.noterange, 0, 127);
            const [gLoB, gHiB] = rangeBounds(b.region.gainrange, 0, 1);

            if (!rangesIntersect(nLoA, nHiA, nLoB, nHiB)) continue;
            if (!rangesIntersect(gLoA, gHiA, gLoB, gHiB)) continue;

            // Pairs within the same pitch stack are always 1:1 gainrange overlaps
            const sameGroup = a.groupId === b.groupId;
            const fA        = a.pitch && a.pitch.isPitched ? a.pitch.frequency : (a.region.frequency || 0);
            const fB        = b.pitch && b.pitch.isPitched ? b.pitch.frequency : (b.region.frequency || 0);
            const fMid      = (!sameGroup && fA > 0 && fB > 0) ? Math.sqrt(fA * fB) : (fA || fB);
            const rateA     = (!sameGroup && fA > 0) ? fMid / fA : 1;
            const rateB     = (!sameGroup && fB > 0) ? fMid / fB : 1;
            const winS      = fMid > 0 && (sameGroup ? groups[a.groupId].isPitched : true) ?
                Math.max(0.04, Math.min(0.20, 10 / fMid)) :
                drumWindow ;

            const rRaw   = measurePairCorrelation(a.mono, b.mono, a.sampleRate, 0, 0, rateA, rateB, winS);
            const rOnset = measurePairCorrelation(a.mono, b.mono, a.sampleRate, a.onset.onsetTime, b.onset.onsetTime, rateA, rateB, winS);
            const rAfter = measurePairCorrelation(a.mono, b.mono, a.sampleRate, a.offset, b.offset, rateA, rateB, winS);

            pairs.push({
                a: i,
                b: j,
                type: sameGroup ? 'gainrange' : 'noterange',
                correlationRaw:     rRaw,
                correlationAtOnset: rOnset,
                correlationAligned: rAfter,
                mixDbRaw:           correlationToMixDb(rRaw),
                mixDbAtOnset:       correlationToMixDb(rOnset),
                mixDbAligned:       correlationToMixDb(rAfter)
            });
        }
    }

    // Aggregate before/after statistics across all overlapping pairs
    let sumRaw = 0, sumOnset = 0, sumAligned = 0;
    for (let i = 0; i < pairs.length; i++) {
        sumRaw     += pairs[i].correlationRaw;
        sumOnset   += pairs[i].correlationAtOnset;
        sumAligned += pairs[i].correlationAligned;
    }

    const nPairs = pairs.length;
    const summary = {
        regionCount:      entries.length,
        groupCount:       groups.length,
        overlapPairCount: nPairs,
        meanCorrelationRaw:     nPairs ? sumRaw     / nPairs : 0,
        meanCorrelationAtOnset: nPairs ? sumOnset   / nPairs : 0,
        meanCorrelationAligned: nPairs ? sumAligned / nPairs : 0
    };

    // Strip bulky mono references from returned region reports
    const regionReports = entries.map(({ mono, ...rest }) => rest);

    return {
        regions: regionReports,
        pairs,
        summary
    };
}
