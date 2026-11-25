/**
Mix(transport, data)
Creates a mix object with gain, pan, phase, and mute controls.
**/

import StageObject from '../modules/stage-object.js';
import AudioObject from '../modules/audio-object.js';
import { connect } from '../modules/connect.js';
import Meter       from '../nodes/meter.js';

const define       = Object.defineProperties;
const fadeDuration = 0.008;

export default class Mix extends AudioObject {
    #input;
    #gain;
    #output;
    #meter;
    #value = 1;
    #mute  = false;

    constructor(transport, data = {}) {
        super(transport, undefined, 1, 0);

        const { context } = transport;
        const input  = this.#input  = new GainNode(context);
        const gain   = this.#gain   = new GainNode(context);
        const output = this.#output = new StereoPannerNode(context);
        const meter  = this.#meter  = new Meter(context);

        // Wire input -> gain -> stereo panner (output) -> meter
        connect(input, gain, output, meter);

        // Expose gain and pan AudioParams directly on this object
        define(this, {
            gain: { value: gain.gain,  enumerable: true },
            pan:  { value: output.pan, enumerable: true }
        });

        // Apply initial data (gain, pan, phase, mute)
        StageObject.assign(this, data);
    }

    /**
    .get(name)
    Exposes `'input'`, `'output'`, and `'meter'` nodes.
    **/
    get(name) {
        if (name === 'input')  return this.#input;
        if (name === 'output') return this.#output;
        if (name === 'meter')  return this.#meter;
        return undefined;
    }

    /**
    .phase
    Boolean.
    **/
    get phase() {
        return this.#value < 0;
    }

    set phase(boolean) {
        this.#value = boolean ? -1 : 1;

        if (!this.#mute) {
            const param = this.#input.gain;
            const time  = this.transport.context.currentTime;
            param.setValueAtTime(-this.#value, time);
            param.linearRampToValueAtTime(this.#value, time + fadeDuration);
        }
    }

    /**
    .mute
    Boolean.
    **/
    get mute() {
        return this.#mute;
    }

    set mute(boolean) {
        const param = this.#input.gain;
        const time  = this.transport.context.currentTime;

        if (boolean) {
            param.setValueAtTime(this.#value, time);
            param.linearRampToValueAtTime(0, time + fadeDuration);
        }
        else {
            param.setValueAtTime(0, time);
            param.linearRampToValueAtTime(this.#value, time + fadeDuration);
        }

        this.#mute = !!boolean;
    }

    destroy() {
        super.destroy();
        this.#input.disconnect();
        this.#gain.disconnect();
        this.#output.disconnect();
        this.#meter.disconnect();
        return this;
    }

    static preload = Meter.preload;

    static config = {
        pan:   { min: -1, max: 1, display: 'stereo-angle' },
        gain:  { min: 0, max: 2, law: 'log-36db', display: 'db', unit: 'dB' },
        phase: { type: 'boolean' },
        mute:  { type: 'boolean' }
    };
}

// Make properties enumerable
Object.defineProperties(Mix.prototype, {
    phase: { enumerable: true },
    mute:  { enumerable: true }
});
