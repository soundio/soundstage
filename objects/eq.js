/**
EQ(transport, data)
Creates an equalizer object with four filter bands: low, lomid, himid, and high.
**/

import StageObject from '../modules/stage-object.js';
import AudioObject from '../modules/audio-object.js';
import { connect } from '../modules/connect.js';

const define = Object.defineProperties;

function defineBand(object, prefix, filter) {
    // Expose band filter type getter/setter and AudioParams
    define(object, {
        [prefix + '-type']: {
            get() { return filter.type; },
            set(value) { filter.type = value; },
            enumerable: true
        },
        [prefix + '-freq']: { value: filter.frequency, enumerable: true },
        [prefix + '-Q']:    { value: filter.Q,         enumerable: true },
        [prefix + '-gain']: { value: filter.gain,      enumerable: true }
    });
}

export default class EQ extends AudioObject {
    #low;
    #lomid;
    #himid;
    #high;

    constructor(transport, data = {}) {
        super(transport, undefined, 1, 0);

        const { context } = transport;
        const low   = this.#low   = new BiquadFilterNode(context, { type: 'highpass',  frequency: 80,   Q: 0.78 });
        const lomid = this.#lomid = new BiquadFilterNode(context, { type: 'peaking',   frequency: 240,  gain: 0 });
        const himid = this.#himid = new BiquadFilterNode(context, { type: 'peaking',   frequency: 2000, gain: 0 });
        const high  = this.#high  = new BiquadFilterNode(context, { type: 'highshelf', frequency: 6000, gain: 0 });

        // Wire four filter bands in series
        connect(low, lomid, himid, high);

        // Expose per-band filter parameters
        defineBand(this, 'low',   low);
        defineBand(this, 'lomid', lomid);
        defineBand(this, 'himid', himid);
        defineBand(this, 'high',  high);

        // Apply initial band data
        StageObject.assign(this, data);
    }

    /**
    .get(name)
    Exposes `'input'` (low band) and `'output'` (high band) nodes.
    **/
    get(name) {
        if (name === 'input')  return this.#low;
        if (name === 'output') return this.#high;
        return undefined;
    }

    destroy() {
        super.destroy();
        this.#low.disconnect();
        this.#lomid.disconnect();
        this.#himid.disconnect();
        this.#high.disconnect();
        return this;
    }

    static config = {
        /** .level **/
        'gain': { min: 0, max: 2, law: 'log-36db', display: 'db', unit: 'dB' },

        /** .low **/
        'low-type': { values: ['lowpass', 'highpass', 'bandpass', 'lowshelf', 'highshelf', 'peaking', 'notch', 'allpass'] },
        'low-freq': { min: 16, max: 16384, law: 'log', unit: 'Hz' },
        'low-Q': { min: 0.0001, max: 1000, law: 'log' },
        'low-gain': { min: -24, max: 24, unit: 'dB' },

        /** .lomid **/
        'lomid-type': { values: ['lowpass', 'highpass', 'bandpass', 'lowshelf', 'highshelf', 'peaking', 'notch', 'allpass'] },
        'lomid-freq': { min: 16, max: 16384, law: 'log', unit: 'Hz' },
        'lomid-Q': { min: 0.0001, max: 1000, law: 'log' },
        'lomid-gain': { min: -24, max: 24, unit: 'dB' },

        /** .himid **/
        'himid-type': { values: ['lowpass', 'highpass', 'bandpass', 'lowshelf', 'highshelf', 'peaking', 'notch', 'allpass'] },
        'himid-freq': { min: 16, max: 16384, law: 'log', unit: 'Hz' },
        'himid-Q': { min: 0.0001, max: 1000, law: 'log' },
        'himid-gain': { min: -24, max: 24, unit: 'dB' },

        /** .high **/
        'high-type': { values: ['lowpass', 'highpass', 'bandpass', 'lowshelf', 'highshelf', 'peaking', 'notch', 'allpass'] },
        'high-freq': { min: 16, max: 16384, law: 'log', unit: 'Hz' },
        'high-Q': { min: 0.0001, max: 1000, law: 'log' },
        'high-gain': { min: -24, max: 24, unit: 'dB' }
    };
}
