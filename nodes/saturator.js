
import id           from 'fn/id.js';
import { connect }  from '../modules/connect.js';
import * as curves  from './waveshaper/curves.js';
import { generate, calculateFnRMS, calculateArrayRMS } from './waveshaper/fns.js';

const assign = Object.assign;
const define = Object.defineProperties;

const waveshapes = assign({
    // Linear
    linear: id,
    // tanh TODO needs to be scaled as tanh(1) is less than 1
    tanh: Math.tanh,
    // atan TODO needs to be scaled?
    atan: (x) => Math.atan(x * 0.5 * Math.PI),
    // poly3
    poly3: (x) => 1.5 * x - 0.5 * Math.pow(x, 3),
    // sin
    sine: (x) => Math.sin(x * 0.5 * Math.PI)
}, curves);

// Length of RMS test arrays
const rmsLength = 512;
// Calculate the RMS of the linear function as reference
const rmsLinear = calculateFnRMS(id, rmsLength);


function calculateRMSNormal(fn, parameters) {
    const rms = calculateFnRMS(fn, rmsLength);
    // Return scaling factor, avoiding division by zero
    return rms === 0 ? 1 : rmsLinear / rms ;
}

function updateCurve(name, curve, parameters, normalised) {
    // Get the waveshaper function
    const fn = waveshapes[name];
    if (!fn) throw new Error(`Saturator: "${ name }" is not a valid waveshape`);

    // Apply normalisation if requested
    const normal = normalised ?
        calculateRMSNormal(fn) :
        1 ;

    // Generate the curve
    let n = curve.length;
    while (n--) {
        const x = (2 * n / (curve.length - 1) - 1);
        curve[n] = normal * fn(x, parameters);
    }

    return curve;
}

export default class Saturator extends GainNode {
    #filter;
    #waveshaper;
    #exciter;
    #output;
    #shape     = Saturator.config.shape.default;
    #normalise = true;

    constructor(context, settings = {}) {
        super(context, settings.gain !== undefined ? { gain: settings.gain } : undefined);

        // Create filter -> waveshaper -> exciter -> output chain
        const filter     = this.#filter     = new BiquadFilterNode(context, { type: 'highpass', frequency: settings.cutoff ?? Saturator.config.cutoff.default });
        const waveshaper = this.#waveshaper = new WaveShaperNode(context);
        const exciter    = this.#exciter    = new BiquadFilterNode(context, {
            type:      'peaking',
            frequency: settings.exciterFrequency ?? settings.exciterFreq ?? Saturator.config.exciterFreq.default,
            Q:         1,
            gain:      settings.exciterGain ?? Saturator.config.exciterGain.default
        });
        const output     = this.#output     = new GainNode(context, { gain: 1 });

        // Wire input (this GainNode) -> internal processing chain
        AudioNode.prototype.connect.call(this, filter);
        connect(filter, waveshaper, exciter, output);

        // Expose internal AudioParams directly on this node
        define(this, {
            cutoff:           { value: filter.frequency,  enumerable: true },
            exciterFrequency: { value: exciter.frequency, enumerable: true },
            exciterGain:      { value: exciter.gain,      enumerable: true }
        });

        // Coefficients for chebyshev curve
        this.parameters = [0, 0.7, 0, 0.3, 0, 0.1, 0, 0.03, 0, 0.01];

        // Set initial shape/normalise and build waveshaper curve
        if (settings.normalise !== undefined) this.#normalise = !!settings.normalise;
        if (settings.shape     !== undefined) this.#shape     = settings.shape;

        const curve = updateCurve(this.#shape, new Float32Array(8192), this.parameters, this.#normalise);
        waveshaper.curve = curve;
        this.rms = calculateArrayRMS(curve);
    }

    connect() {
        return this.#output.connect.apply(this.#output, arguments);
    }

    disconnect() {
        return this.#output.disconnect.apply(this.#output, arguments);
    }

    destroy() {
        AudioNode.prototype.disconnect.call(this);
        this.#filter.disconnect();
        this.#waveshaper.disconnect();
        this.#exciter.disconnect();
        this.#output.disconnect();
        return this;
    }

    /** .curve **/
    get curve() { return this.#waveshaper.curve; }

    /** .shape **/
    get shape() { return this.#shape; }

    set shape(name) {
        if (!waveshapes[name]) {
            throw new Error(`Saturator: shape "${ name }" not a waveshape`);
        }

        const curve = this.#waveshaper.curve;

        // Update the curve and store the RMS value
        this.#waveshaper.curve = updateCurve(name, curve, this.parameters, this.#normalise);
        this.#shape = name;
        this.rms = calculateArrayRMS(curve);
    }

    /** .normalise **/
    get normalise() {
        return this.#normalise;
    }

    set normalise(normalised) {
        if (this.#normalise === !!normalised) return;
        this.#normalise = !!normalised;

        // Update the curve with the new normalisation setting
        const curve = this.#waveshaper.curve;
        this.#waveshaper.curve = updateCurve(this.#shape, curve, this.parameters, normalised);
        this.rms = calculateArrayRMS(curve);
    }

    static name = 'SaturatorNode';

    static config = {
        shape:       { values: Object.keys(waveshapes), default: 'linear' },
        rms:         { display: 'text', readonly: true },
        cutoff:      { min: 32,   max: 4096,  law: 'log', default: 256,  unit: 'Hz' },
        gain:        { min: 0.25, max: 8,     law: 'log', default: 1,    unit: 'dB' },
        exciterFreq: { min: 1000, max: 12000, law: 'log', default: 3500, unit: 'Hz' },
        exciterGain: { min: -12,  max: 12,    law: 'linear', default: 0, unit: 'dB'  }
    }
}

define(Saturator.prototype, {
    shape:     { enumerable: true },
    normalise: { enumerable: true },
    rms:       { enumerable: false, writable: true }
});
