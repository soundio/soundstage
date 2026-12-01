
import {
    assert,
    assertEquals as equals,
    assertAlmostEquals as almostEquals
} from 'jsr:@std/assert@1';

import { createKWeightingFilters } from './filter.js';
import {
    calculateLoudness,
    calculateShortWindowLUFS,
    calculateIntegratedLUFS,
    calculatePercussiveLUFS,
    calculateTruePeak,
    calculateDynamicRange,
    detectTransients
} from './detect.js';
import {
    detectOnset,
    detectPitch,
    measureFundamentalPhase,
    crossCorrelateLag,
    alignSampleMapRegions,
    correlationToMixDb
} from './align.js';


const SR = 48000;

// Create a minimal AudioBuffer-like wrapper over Float32Array channels
function makeBuffer(channels, sampleRate = SR) {
    return {
        numberOfChannels: channels.length,
        length:           channels[0].length,
        sampleRate,
        duration:         channels[0].length / sampleRate,
        getChannelData:   (c) => channels[c]
    };
}

// Synthesise a decaying multi-harmonic note with pre-roll silence, phase offset, and soft attack
function synthNote(freq, {
    duration   = 0.5,
    preRoll    = 0,
    phase      = 0,
    attack     = 0.006,
    decay      = 3.0,
    amp        = 0.8,
    harmonics  = [1.0, 0.55, 0.3, 0.15]
} = {}) {
    const length     = Math.round(duration * SR);
    const preSamples = Math.round(preRoll * SR);
    const data       = new Float32Array(length);

    for (let i = preSamples; i < length; i++) {
        const t   = (i - preSamples) / SR;
        const env = Math.min(1, t / attack) * Math.exp(-decay * t);
        let s = 0;
        for (let h = 0; h < harmonics.length; h++) {
            const k = h + 1;
            s += harmonics[h] * Math.sin(2 * Math.PI * freq * k * t + k * phase);
        }
        data[i] = amp * env * s * 0.5;
    }

    return makeBuffer([data], SR);
}

// Synthesise a downward-sweeping percussive kick drum hit with configurable pre-roll
function synthKick({ preRoll = 0, duration = 0.25, amp = 0.9, fStart = 140, fEnd = 48 } = {}) {
    const length     = Math.round(duration * SR);
    const preSamples = Math.round(preRoll * SR);
    const data       = new Float32Array(length);
    let phase        = 0;

    for (let i = preSamples; i < length; i++) {
        const t    = (i - preSamples) / SR;
        const freq = fEnd + (fStart - fEnd) * Math.exp(-t / 0.02);
        phase += 2 * Math.PI * freq / SR;
        const env = Math.min(1, t / 0.001) * Math.exp(-t / 0.06);
        data[i] = amp * env * Math.sin(phase);
    }

    return makeBuffer([data], SR);
}


/* --- filter.js & detect.js tests --- */

Deno.test('createKWeightingFilters() matches ITU-R BS.1770-4 Table 1 & 2 at 48 kHz', () => {
    const { shelf, highpass } = createKWeightingFilters(48000);
    almostEquals(shelf.b[0],     1.53512485958697, 1e-10);
    almostEquals(shelf.b[1],    -2.69169618940638, 1e-10);
    almostEquals(shelf.b[2],     1.19839281085285, 1e-10);
    almostEquals(shelf.a[1],    -1.69065929318241, 1e-10);
    almostEquals(shelf.a[2],     0.73248077421585, 1e-10);
    almostEquals(highpass.a[1], -1.99004745483398, 1e-10);
    almostEquals(highpass.a[2],  0.99007225036621, 1e-10);
});

Deno.test('calculateShortWindowLUFS() & calculatePercussiveLUFS() match BS.1770-4 calibration', () => {
    const len   = SR * 2;
    const amp23 = Math.pow(10, -23 / 20);
    const s0    = new Float32Array(len);
    const s23   = new Float32Array(len);

    for (let i = 0; i < len; i++) {
        const v = Math.sin(2 * Math.PI * 1000 * i / SR);
        s0[i]  = v;
        s23[i] = v * amp23;
    }

    almostEquals(calculateShortWindowLUFS(makeBuffer([s0]), SR, 0.4),      -3.01, 0.05);
    almostEquals(calculateShortWindowLUFS(makeBuffer([s0, s0]), SR, 0.4),   0.00, 0.05);
    almostEquals(calculateShortWindowLUFS(makeBuffer([s23, s23]), SR, 0.4), -23.0, 0.05);

    // Stereo identical channels must be exactly +3.01 dB above mono
    const monoPerc   = calculatePercussiveLUFS(makeBuffer([s23]), SR, 0.02);
    const stereoPerc = calculatePercussiveLUFS(makeBuffer([s23, s23]), SR, 0.02);
    almostEquals(stereoPerc - monoPerc, 3.0103, 0.02);

    // Combined single-pass calculateLoudness() must match individual LUFS functions exactly
    const combined = calculateLoudness(makeBuffer([s23, s23]), SR, { attackTime: 0.02, windowSize: 0.4 });
    equals(combined.percussiveLUFS,  stereoPerc);
    equals(combined.shortWindowLUFS, calculateShortWindowLUFS(makeBuffer([s23, s23]), SR, 0.4));
    equals(combined.integratedLUFS,  calculateIntegratedLUFS(makeBuffer([s23, s23]), SR));
    almostEquals(combined.integratedLUFS, -23.0, 0.05);

    // BS.1770-4 integrated loudness gates out trailing silence (only the 3 straddling boundary blocks dilute 17 full blocks: -23.34 LUFS vs ungated -26.01)
    const padded = new Float32Array(SR * 4);
    padded.set(s23, 0);
    almostEquals(calculateIntegratedLUFS(makeBuffer([padded, padded]), SR), -23.34, 0.1);
});

Deno.test('calculateTruePeak() detects +3.01 dBTP inter-sample over on 0 dBFS Fs/4 signal', () => {
    const len  = 4096;
    const data = new Float32Array(len);
    for (let i = 0; i < len; i++) {
        const fade = i < 64 ? i / 64 : i > len - 64 ? (len - 1 - i) / 64 : 1;
        data[i] = fade * Math.SQRT2 * Math.sin(2 * Math.PI * (SR / 4) * i / SR + Math.PI / 4);
    }

    const tp = calculateTruePeak(makeBuffer([data]), SR);
    almostEquals(tp, Math.SQRT2, 0.005);
});

Deno.test('detectTransients() & calculateDynamicRange() handle multi-hit, short, and silent audio', () => {
    const hitBuf = new Float32Array(SR);
    for (const pos of [4800, 16800, 28800]) {
        for (let i = 0; i < 4800; i++) {
            hitBuf[pos + i] += Math.sin(2 * Math.PI * 200 * i / SR) * Math.exp(-i / 600);
        }
    }

    const hits = detectTransients(makeBuffer([hitBuf]), SR, 0.3);
    equals(hits.length, 3);

    equals(calculateDynamicRange(makeBuffer([new Float32Array(100).fill(0.5)]), SR, 0.1, 0.05), 0);
    equals(calculateDynamicRange(makeBuffer([new Float32Array(SR)]), SR, 0.1, 0.05), 0);
});


/* --- align.js tests --- */

Deno.test('detectOnset() locates pre-roll attack foot accurately and handles edge cases', () => {
    const note = synthNote(261.63, { preRoll: 0.024, attack: 0.005 });
    const res  = detectOnset(note, SR);

    // Onset foot should land within ~2 ms of the true 24 ms pre-roll start
    almostEquals(res.onsetTime, 0.024, 0.0025);
    assert(res.peakAmp > 0.3);

    // Hot/zero-crossing start at sample 0 must land on exact onsetIndex === 0 (never off-by-one at sample 1)
    const hot = synthKick({ preRoll: 0 });
    equals(detectOnset(hot, SR).onsetIndex, 0);
    const neat = synthNote(261.63, { preRoll: 0, attack: 0.005 });
    equals(detectOnset(neat, SR).onsetIndex, 0);

    // Silent buffer returns cleanly with zeros
    const silent = detectOnset(makeBuffer([new Float32Array(1024)]), SR);
    equals(silent.onsetIndex, 0);
    equals(silent.peakAmp, 0);

    // Lowering footDb pre-roll gate moves onsetTime monotonically earlier on a ramped attack
    const ramp = synthNote(440, { preRoll: 0.020, attack: 0.120 });
    const g12  = detectOnset(ramp, SR, { footDb: -12 });
    const g36  = detectOnset(ramp, SR, { footDb: -36 });
    const g60  = detectOnset(ramp, SR, { footDb: -60 });
    assert(g60.onsetTime < g36.onsetTime, `expected -60dB (${ g60.onsetTime }) < -36dB (${ g36.onsetTime })`);
    assert(g36.onsetTime < g12.onsetTime, `expected -36dB (${ g36.onsetTime }) < -12dB (${ g12.onsetTime })`);
    almostEquals(g60.onsetTime, 0.020, 0.001);
});

Deno.test('detectPitch() resolves low bass, detuned mid tones, and rejects broadband noise', () => {
    // Low piano C1 (32.703 Hz) with weak fundamental and stronger 2nd/3rd harmonics
    const c1 = synthNote(32.703, { duration: 0.6, harmonics: [0.35, 1.0, 0.8, 0.4] });
    const r1 = detectPitch(c1, SR, 32.703);
    assert(r1.isPitched, `expected C1 pitched, clarity=${ r1.clarity }`);
    almostEquals(r1.frequency, 32.703, 0.05);

    // A4 detuned by +17.5 cents
    const targetHz = 440 * Math.pow(2, 17.5 / 1200);
    const a4       = synthNote(targetHz, { duration: 0.4 });
    const r2       = detectPitch(a4, SR, 440);
    assert(r2.isPitched);
    almostEquals(r2.cents, 17.5, 0.5);

    // White noise (hi-hat proxy) at nominal GM drum pitch 92.5 Hz must be flagged unpitched
    const noise = new Float32Array(SR * 0.25);
    let seed = 42;
    for (let i = 0; i < noise.length; i++) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        noise[i] = ((seed / 0xffffffff) * 2 - 1) * Math.exp(-i / (SR * 0.08));
    }
    const rNoise = detectPitch(makeBuffer([noise]), SR, 92.5);
    equals(rNoise.isPitched, false);
});

Deno.test('measureFundamentalPhase() aligns inverted sinusoids via exact deltaTime', () => {
    const freq  = 220;
    const len   = SR * 0.25;
    const pos   = new Float32Array(len);
    const inv   = new Float32Array(len);
    for (let i = 0; i < len; i++) {
        const s = Math.sin(2 * Math.PI * freq * i / SR);
        pos[i] =  s;
        inv[i] = -s;
    }

    const pPos = measureFundamentalPhase(makeBuffer([pos]), SR, freq, 0, { targetPhase: -Math.PI / 2 });
    const pInv = measureFundamentalPhase(makeBuffer([inv]), SR, freq, 0, { targetPhase: -Math.PI / 2 });

    // Positive sine is already at -PI/2; inverted sine needs +/- half period (2.273 ms)
    almostEquals(pPos.deltaTime, 0, 1e-5);
    almostEquals(Math.abs(pInv.deltaTime), 0.5 / freq, 1e-5);
    assert(pPos.strength > 0.9);
});

Deno.test('crossCorrelateLag() recovers sub-sample positive and negative lags accurately', () => {
    // Broadband burst shifted by fractional +14.3 samples and -7.6 samples
    const base = new Float32Array(SR * 0.15);
    for (let i = 1000; i < 4000; i++) {
        const t = (i - 1000) / SR;
        base[i] = Math.exp(-t / 0.015) * (Math.sin(2 * Math.PI * 180 * t) + 0.6 * Math.sin(2 * Math.PI * 510 * t));
    }

    function shiftSignal(src, lagSamples) {
        const out = new Float32Array(src.length);
        for (let i = 0; i < out.length; i++) {
            const p = i - lagSamples;
            if (p < 0 || p >= src.length - 1) continue;
            const k = Math.floor(p);
            const f = p - k;
            out[i] = src[k] + f * (src[k + 1] - src[k]);
        }
        return out;
    }

    // Target delayed by +14.3 samples -> lagSamples should be +14.3
    const posRes = crossCorrelateLag(makeBuffer([base]), makeBuffer([shiftSignal(base, 14.3)]), SR, {
        windowSeconds: 0.08,
        maxLagSeconds: 0.005
    });
    almostEquals(posRes.lagSamples, 14.3, 0.15);
    assert(posRes.correlationAfter > 0.995);

    // Target early by -7.6 samples -> lagSamples should be -7.6
    const negRes = crossCorrelateLag(makeBuffer([base]), makeBuffer([shiftSignal(base, -7.6)]), SR, {
        windowSeconds: 0.08,
        maxLagSeconds: 0.005
    });
    almostEquals(negRes.lagSamples, -7.6, 0.15);
    assert(negRes.correlationAfter > 0.995);
});

Deno.test('alignSampleMapRegions() aligns velocity stacks, key-crossfaded notes, and drum hits', () => {
    // 1. Same-pitch C4 velocity stack with varied pre-rolls and inverted phase
    const c4 = 261.6256;
    const regionsVel = [
        { buffer: synthNote(c4, { preRoll: 0.018, phase: 0.0,     amp: 0.45 }), frequency: c4, noterange: [58, 62], gainrange: [0, 0.4, 0.6] },
        { buffer: synthNote(c4, { preRoll: 0.031, phase: Math.PI, amp: 0.75 }), frequency: c4, noterange: [58, 62], gainrange: [0.3, 0.6, 0.85] },
        { buffer: synthNote(c4, { preRoll: 0.004, phase: 1.9,     amp: 0.95 }), frequency: c4, noterange: [58, 62], gainrange: [0.65, 0.85, 1.0] }
    ];
    const velResult = alignSampleMapRegions(regionsVel);
    for (const r of velResult.regions) assert(r.offset >= 0, `negative offset ${ r.offset }`);
    assert(velResult.summary.meanCorrelationAligned > 0.98, `vel r=${ velResult.summary.meanCorrelationAligned }`);

    // 2. Cross-pitch noterange overlap (C3 & E3 with 180-degree opposite phases and different pre-rolls)
    const c3 = 130.8128;
    const e3 = 164.8138;
    const regionsKey = [
        { buffer: synthNote(c3, { preRoll: 0.015, phase: 0.0,     amp: 0.8 }), frequency: c3, noterange: [46, 48, 50, 52], gainrange: [0, 1] },
        { buffer: synthNote(e3, { preRoll: 0.026, phase: Math.PI, amp: 0.8 }), frequency: e3, noterange: [50, 52, 54, 56], gainrange: [0, 1] }
    ];
    const keyResult = alignSampleMapRegions(regionsKey);
    equals(keyResult.pairs.length, 1);
    equals(keyResult.pairs[0].type, 'noterange');
    assert(keyResult.pairs[0].correlationAligned > 0.95, `key crossfade r=${ keyResult.pairs[0].correlationAligned }`);
    assert(correlationToMixDb(keyResult.pairs[0].correlationAligned) > -0.2);

    // 3. Unpitched drum stack (3 kick hits with staggered pre-rolls under GM note 65.4 Hz)
    const regionsDrum = [
        { buffer: synthKick({ preRoll: 0.002, amp: 0.4 }), frequency: 65.4, noterange: [36], gainrange: [0, 0.4, 0.6] },
        { buffer: synthKick({ preRoll: 0.014, amp: 0.7 }), frequency: 65.4, noterange: [36], gainrange: [0.3, 0.6, 0.85] },
        { buffer: synthKick({ preRoll: 0.007, amp: 0.95 }), frequency: 65.4, noterange: [36], gainrange: [0.65, 0.85, 1.0] }
    ];
    const drumResult = alignSampleMapRegions(regionsDrum);
    for (const r of drumResult.regions) assert(r.offset >= 0);
    assert(drumResult.summary.meanCorrelationAligned > 0.98, `drum r=${ drumResult.summary.meanCorrelationAligned }`);
});
