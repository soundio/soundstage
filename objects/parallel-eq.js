/**
ParallelEQ(transport, data)
Creates a parallel additive/subtractive equalizer with four filter bands plus a
dry signal path.

This implementation uses a true parallel additive/subtractive approach with:
- Lowpass filter for low frequencies
- Bandpass filter for low-mids
- Bandpass filter for high-mids
- Highpass filter for high frequencies

Each band can be independently boosted or cut via its gain parameter. This
design enables more precise control over specific frequency ranges compared to
traditional serial EQs, as changing one band doesn't affect the processing of
others. The dry path allows blending in the unprocessed signal as needed.
**/

import StageObject from '../modules/stage-object.js';
import AudioObject from '../modules/audio-object.js';
import { connect } from '../modules/connect.js';

const define = Object.defineProperties;

function defineBand(object, prefix, filter, gain) {
    // Expose band filter type getter/setter and AudioParams
    define(object, {
        [prefix + '-type']: {
            get() { return filter.type; },
            set(value) { filter.type = value; },
            enumerable: true
        },
        [prefix + '-freq']: { value: filter.frequency, enumerable: true },
        [prefix + '-Q']:    { value: filter.Q,         enumerable: true },
        [prefix + '-gain']: { value: gain.gain,        enumerable: true }
    });
}

export default class ParallelEQ extends AudioObject {
    #input;
    #output;
    #nodes;

    constructor(transport, data = {}) {
        super(transport, undefined, 1, 0);

        const { context } = transport;
        const input       = this.#input  = new GainNode(context, { gain: 1 });
        const output      = this.#output = new GainNode(context, { gain: 1 });
        const dry         = new GainNode(context, { gain: 1 });

        // Create four parallel filter + gain band paths
        const low         = new BiquadFilterNode(context, { type: 'lowpass',  frequency: 200,  Q: 0.7 });
        const lowGain     = new GainNode(context, { gain: 0 });
        const lomid       = new BiquadFilterNode(context, { type: 'bandpass', frequency: 500,  Q: 1 });
        const lomidGain   = new GainNode(context, { gain: 0 });
        const himid       = new BiquadFilterNode(context, { type: 'bandpass', frequency: 2000, Q: 1 });
        const himidGain   = new GainNode(context, { gain: 0 });
        const high        = new BiquadFilterNode(context, { type: 'highpass', frequency: 5000, Q: 0.7 });
        const highGain    = new GainNode(context, { gain: 0 });

        this.#nodes = [input, output, dry, low, lowGain, lomid, lomidGain, himid, himidGain, high, highGain];

        // Wire dry path and four parallel band paths from input to output
        connect(input, dry, output);
        connect(input, low,   lowGain,   output);
        connect(input, lomid, lomidGain, output);
        connect(input, himid, himidGain, output);
        connect(input, high,  highGain,  output);

        // Expose dry gain and per-band filter/gain parameters
        define(this, {
            dry: { value: dry.gain, enumerable: true }
        });
        defineBand(this, 'low',   low,   lowGain);
        defineBand(this, 'lomid', lomid, lomidGain);
        defineBand(this, 'himid', himid, himidGain);
        defineBand(this, 'high',  high,  highGain);

        // Apply initial data
        StageObject.assign(this, data);
    }

    /**
    .get(name)
    Exposes `'input'` and `'output'` gain buses.
    **/
    get(name) {
        if (name === 'input')  return this.#input;
        if (name === 'output') return this.#output;
        return undefined;
    }

    destroy() {
        super.destroy();
        for (let i = 0; i < this.#nodes.length; i++) this.#nodes[i].disconnect();
        this.#nodes.length = 0;
        return this;
    }

    static config = {
        /** .dry signal level **/
        'dry': { min: 0, max: 2, default: 1, law: 'linear' },

        /** .low band - only lowpass filter for low frequencies **/
        'low-type': { values: ['lowpass'], default: 'lowpass' },
        'low-freq': { min: 20, max: 2000, default: 200, law: 'log', unit: 'Hz' },
        'low-Q':    { min: 0.1, max: 10, default: 0.7, law: 'log' },
        'low-gain': { min: -24, max: 24, default: 0, unit: 'dB' },

        /** .lomid band - only bandpass filter for low mids **/
        'lomid-type': { values: ['bandpass'], default: 'bandpass' },
        'lomid-freq': { min: 100, max: 1000, default: 500, law: 'log', unit: 'Hz' },
        'lomid-Q':    { min: 0.1, max: 10, default: 1, law: 'log' },
        'lomid-gain': { min: -24, max: 24, default: 0, unit: 'dB' },

        /** .himid band - only bandpass filter for high mids **/
        'himid-type': { values: ['bandpass'], default: 'bandpass' },
        'himid-freq': { min: 1000, max: 5000, default: 2000, law: 'log', unit: 'Hz' },
        'himid-Q':    { min: 0.1, max: 10, default: 1, law: 'log' },
        'himid-gain': { min: -24, max: 24, default: 0, unit: 'dB' },

        /** .high band - only highpass filter for high frequencies **/
        'high-type': { values: ['highpass'], default: 'highpass' },
        'high-freq': { min: 2000, max: 20000, default: 5000, law: 'log', unit: 'Hz' },
        'high-Q':    { min: 0.1, max: 10, default: 0.7, law: 'log' },
        'high-gain': { min: -24, max: 24, default: 0, unit: 'dB' }
    };
}
