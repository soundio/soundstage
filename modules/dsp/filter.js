/**
createFilterHighPass(frequency, Q, sampleRate)
Creates RBJ biquad coefficients for a 2nd-order high-pass filter.
**/
export function createFilterHighPass(frequency, Q, sampleRate) {
    const w0    = 2 * Math.PI * frequency / sampleRate;
    const cosW0 = Math.cos(w0);
    const sinW0 = Math.sin(w0);
    const alpha = sinW0 / (2 * Q);

    // Normalised high-pass transfer coefficients
    const b0 =  (1 + cosW0) / 2;
    const b1 = -(1 + cosW0);
    const b2 =  (1 + cosW0) / 2;
    const a0 = 1 + alpha;
    const a1 = -2 * cosW0;
    const a2 = 1 - alpha;

    return {
        b: [b0 / a0, b1 / a0, b2 / a0],
        a: [1, a1 / a0, a2 / a0]
    };
}

/**
createFilterHighShelf(frequency, Q, gain, sampleRate)
Creates RBJ biquad coefficients for a high-shelf filter (`gain` in dB).
**/
export function createFilterHighShelf(frequency, Q, gain, sampleRate) {
    const w0    = 2 * Math.PI * frequency / sampleRate;
    const cosW0 = Math.cos(w0);
    const sinW0 = Math.sin(w0);
    const A     = Math.pow(10, gain / 40);
    const beta  = Math.sqrt(A) / Q;

    // Normalised high-shelf transfer coefficients
    const b0 = A * ((A + 1) + (A - 1) * cosW0 + beta * sinW0);
    const b1 = -2 * A * ((A - 1) + (A + 1) * cosW0);
    const b2 = A * ((A + 1) + (A - 1) * cosW0 - beta * sinW0);
    const a0 = (A + 1) - (A - 1) * cosW0 + beta * sinW0;
    const a1 = 2 * ((A - 1) - (A + 1) * cosW0);
    const a2 = (A + 1) - (A - 1) * cosW0 - beta * sinW0;

    return {
        b: [b0 / a0, b1 / a0, b2 / a0],
        a: [1, a1 / a0, a2 / a0]
    };
}

/**
createFilterLowPass(frequency, Q, sampleRate)
Creates RBJ biquad coefficients for a 2nd-order low-pass filter.
**/
export function createFilterLowPass(frequency, Q, sampleRate) {
    const w0    = 2 * Math.PI * frequency / sampleRate;
    const cosW0 = Math.cos(w0);
    const sinW0 = Math.sin(w0);
    const alpha = sinW0 / (2 * Q);

    // Normalised low-pass transfer coefficients
    const b0 = (1 - cosW0) / 2;
    const b1 =  1 - cosW0;
    const b2 = (1 - cosW0) / 2;
    const a0 = 1 + alpha;
    const a1 = -2 * cosW0;
    const a2 = 1 - alpha;

    return {
        b: [b0 / a0, b1 / a0, b2 / a0],
        a: [1, a1 / a0, a2 / a0]
    };
}

/**
createFilterLowShelf(frequency, Q, gain, sampleRate)
Creates RBJ biquad coefficients for a low-shelf filter (`gain` in dB).
**/
export function createFilterLowShelf(frequency, Q, gain, sampleRate) {
    const w0    = 2 * Math.PI * frequency / sampleRate;
    const cosW0 = Math.cos(w0);
    const sinW0 = Math.sin(w0);
    const A     = Math.pow(10, gain / 40);
    const beta  = Math.sqrt(A) / Q;

    // Normalised low-shelf transfer coefficients
    const b0 = A * ((A + 1) - (A - 1) * cosW0 + beta * sinW0);
    const b1 = 2 * A * ((A - 1) - (A + 1) * cosW0);
    const b2 = A * ((A + 1) - (A - 1) * cosW0 - beta * sinW0);
    const a0 = (A + 1) + (A - 1) * cosW0 + beta * sinW0;
    const a1 = -2 * ((A - 1) + (A + 1) * cosW0);
    const a2 = (A + 1) + (A - 1) * cosW0 - beta * sinW0;

    return {
        b: [b0 / a0, b1 / a0, b2 / a0],
        a: [1, a1 / a0, a2 / a0]
    };
}

/**
createKWeightingFilters(sampleRate)
Creates the two-stage ITU-R BS.1770-4 K-weighting biquad cascade (pre-filter
high-shelf + RLB high-pass) derived for any `sampleRate` via exact bilinear
transformation (reproducing BS.1770-4 Table 1 & 2 at 48 kHz).
**/
export function createKWeightingFilters(sampleRate) {
    // Stage 1: Acoustic head-modelling high-shelf (+4 dB above ~1.68 kHz)
    const f1 = 1681.974450955533;
    const G1 = 3.999843853973347;
    const Q1 = 0.7071752369554196;
    const K1 = Math.tan(Math.PI * f1 / sampleRate);
    const Vh = Math.pow(10, G1 / 20);
    const Vb = Math.pow(Vh, 0.4996667741545416);
    const d1 = 1 + K1 / Q1 + K1 * K1;

    const shelf = {
        b: [
            (Vh + Vb * K1 / Q1 + K1 * K1) / d1,
            2 * (K1 * K1 - Vh) / d1,
            (Vh - Vb * K1 / Q1 + K1 * K1) / d1
        ],
        a: [
            1,
            2 * (K1 * K1 - 1) / d1,
            (1 - K1 / Q1 + K1 * K1) / d1
        ]
    };

    // Stage 2: Revised Low-frequency B-curve (RLB) high-pass (~38.14 Hz)
    const f2 = 38.13547087602444;
    const Q2 = 0.5003270373238773;
    const K2 = Math.tan(Math.PI * f2 / sampleRate);
    const d2 = 1 + K2 / Q2 + K2 * K2;

    const highpass = {
        b: [1, -2, 1],
        a: [
            1,
            2 * (K2 * K2 - 1) / d2,
            (1 - K2 / Q2 + K2 * K2) / d2
        ]
    };

    return { shelf, highpass };
}

/**
applyFilter(samples, filter)
Applies a biquad filter using Direct Form II Transposed. Returns a new
`Float32Array` with the filtered samples.
**/
export function applyFilter(samples, filter) {
    const length = samples.length;
    const output = new Float32Array(length);
    const [b0, b1, b2] = filter.b;
    const [, a1, a2]   = filter.a;

    // Direct Form II Transposed state registers
    let z1 = 0;
    let z2 = 0;

    for (let i = 0; i < length; i++) {
        const x = samples[i];
        const y = b0 * x + z1;
        z1 = b1 * x - a1 * y + z2;
        z2 = b2 * x - a2 * y;
        output[i] = y;
    }

    return output;
}

/**
applyBiquadCascade(samples, f1, f2, output)
Fuses two biquad filters in one pass with zero intermediate allocation,
writing into `output` (or a newly allocated `Float32Array` if omitted).
**/
export function applyBiquadCascade(samples, f1, f2, output = new Float32Array(samples.length)) {
    const length = samples.length;
    const [b10, b11, b12] = f1.b;
    const [, a11, a12]    = f1.a;
    const [b20, b21, b22] = f2.b;
    const [, a21, a22]    = f2.a;

    // Stage 1 and Stage 2 Direct Form II Transposed registers
    let s1z1 = 0, s1z2 = 0;
    let s2z1 = 0, s2z2 = 0;

    for (let i = 0; i < length; i++) {
        const x  = samples[i];
        const y1 = b10 * x + s1z1;
        s1z1 = b11 * x - a11 * y1 + s1z2;
        s1z2 = b12 * x - a12 * y1;

        const y2 = b20 * y1 + s2z1;
        s2z1 = b21 * y1 - a21 * y2 + s2z2;
        s2z2 = b22 * y1 - a22 * y2;
        output[i] = y2;
    }

    return output;
}