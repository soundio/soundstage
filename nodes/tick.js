
import toGain         from 'fn/to-gain.js';
import { connect }    from '../modules/connect.js';
import parseFrequency from '../modules/parse/parse-frequency.js';
import parseGain      from '../modules/parse/parse-gain.js';
import { releaseAtTime60 } from '../modules/param.js';

const define = Object.defineProperties;

export const defaults = {
    gain:      0.25,
    attack:    0.001,
    release:   0.06,
    resonance: 22
};

export default class Tick {
    #osc;
    #filter;
    #gain;
    #output;

    constructor(context, settings = {}) {
        // Create osc -> filter -> envelope gain -> output gain chain
        const osc    = this.#osc    = new OscillatorNode(context, { channelCount: 1, type: 'square', frequency: 440, detune: 0 });
        const filter = this.#filter = new BiquadFilterNode(context, { channelCount: 1 });
        const gain   = this.#gain   = new GainNode(context, { channelCount: 1, gain: 0 });
        const output = this.#output = new GainNode(context, { channelCount: 1, gain: settings.gain ?? 1 });

        connect(osc, filter, gain, output);

        // Expose context (non-enumerable) and output gain AudioParam
        define(this, {
            context: { value: context },
            gain:    { value: output.gain, enumerable: true }
        });

        osc.start(context.currentTime);
        this.attack    = settings.attack    ?? defaults.attack;
        this.release   = settings.release   ?? defaults.release;
        this.resonance = settings.resonance ?? defaults.resonance;
    }

    get numberOfInputs()  { return 0; }
    get numberOfOutputs() { return 1; }

    connect() {
        return this.#output.connect.apply(this.#output, arguments);
    }

    disconnect() {
        return this.#output.disconnect.apply(this.#output, arguments);
    }

    destroy() {
        this.#osc.stop();
        this.#osc.disconnect();
        this.#filter.disconnect();
        this.#gain.disconnect();
        this.#output.disconnect();
        return this;
    }

    start(time = this.context.currentTime, frequency = 440, gain = 0.125) {
        frequency = parseFrequency(frequency);
        gain      = parseGain(gain);

        const o = this.#osc;
        const f = this.#filter;
        const g = this.#gain;
        const attack    = this.attack;
        const release   = this.release;
        const resonance = this.resonance;

        o.frequency.cancelAndHoldAtTime(time);
        o.frequency.setValueAtTime(frequency, time);
        o.frequency.exponentialRampToValueAtTime(frequency / 1.06, time + release);

        f.frequency.cancelAndHoldAtTime(time);
        f.frequency.setValueAtTime(frequency * 1.1, time);
        f.frequency.exponentialRampToValueAtTime(frequency * 4.98, time);
        f.frequency.exponentialRampToValueAtTime(frequency * 1.5, time + release);

        f.Q.cancelAndHoldAtTime(time);
        f.Q.setValueAtTime(0, time);
        f.Q.linearRampToValueAtTime(resonance, time + attack);
        releaseAtTime60(f.Q, release, time + attack);

        g.gain.cancelAndHoldAtTime(time);
        g.gain.setValueAtTime(0, time);
        g.gain.linearRampToValueAtTime(gain, time + attack);
        releaseAtTime60(g.gain, release, time + attack);

        return this;
    }

    stop() {
        return this;
    }

    static config = {
        gain:      { min: toGain(-36), max: toGain(6), law: 'log', display: 'db', unit: 'dB' },
        resonance: { min: 0,           max: 25,        law: 'log-24db' },
        attack:    { min: 0.00016,     max: 0.032,     law: 'log-24db', unit: 's' },
        release:   { min: 0.001,       max: 1,         law: 'log-48db', unit: 's' }
    }
}
