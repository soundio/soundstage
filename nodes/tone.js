
/**
Tone(context, settings)

```
const tone = stage.nodes.create('tone', {
    type: 'sine',      // String 'sine', 'square', 'sawtooth', 'triangle'
    frequency: 440,    // Frequency in Hz
    detune: 0,         // Deviation from frequency in cents
    gain: 1,           // A float nominally in the range 0-1
    attack: 0,         // Attack duration on `.start()`
    release: 0         // Release duration, the time to fade -60dB, on `.stop()`
});
```

A tone object is a simple wrapper for a standard oscillator node, but where an
oscillator may only be started once, a tone can be started and stopped at will.

It is unusual to create tones directly, but they are an essential component for
defining voices for instruments.
**/

import Playable                          from '../modules/playable.js';
import { connect }                       from '../modules/connect.js';
import { attackAtTime, releaseAtTime60 } from '../modules/param.js';

const define       = Object.defineProperties;

// Duration in seconds of the anti-click fade scheduled when choking an active
// tone before a stolen voice is reused.
const FADEDURATION = 0.004;

const defaults = {
    type:      'sine',
    frequency: 440,
    detune:    0,
    attack:    0.01,
    // The t60 decay time
    release:   0.06
};

export default class Tone extends Playable {
    #osc;
    #output;

    constructor(context, settings = defaults) {
        super(context);

        // Create oscillator -> output gain chain
        const osc    = this.#osc    = new OscillatorNode(context, {
            type:      settings.type      ?? defaults.type,
            frequency: settings.frequency ?? defaults.frequency,
            detune:    settings.detune    ?? defaults.detune
        });
        const output = this.#output = new GainNode(context, { gain: 0 });
        connect(osc, output);

        // Expose oscillator detune AudioParam directly
        define(this, {
            detune: { value: osc.detune, enumerable: true }
        });

        this.attack  = settings.attack  ?? defaults.attack;
        this.release = settings.release ?? defaults.release;

        osc.start(context.currentTime);
    }

    get numberOfInputs()  { return 0; }
    get numberOfOutputs() { return 1; }

    /**
    .type
    A string. One of `'sine'`, `'square'`, `'sawtooth'` or `'triangle'`.
    **/
    get type()      { return this.#osc.type; }
    set type(value) { this.#osc.type = value; }

    connect() {
        return this.#output.connect.apply(this.#output, arguments);
    }

    disconnect() {
        return this.#output.disconnect.apply(this.#output, arguments);
    }

    destroy() {
        this.#osc.stop();
        this.#osc.disconnect();
        this.#output.disconnect();
        return this;
    }

    /**
    .start(time, frequency, gain)
    Start the tone at `time`.
    **/
    start(time, frequency = 440, gain = 1) {
        super.start(time);
        this.#osc.frequency.setValueAtTime(frequency, this.startTime);
        attackAtTime(this.#output.gain, gain, this.attack, this.startTime);
        return this;
    }

    /**
    .stop(time)
    Stop the tone at `time`.
    **/
    stop(time = this.context.currentTime) {
        // Stopped before scheduled startTime: cancel cued start silently
        if (time <= this.startTime) {
            this.#osc.frequency.cancelScheduledValues(this.startTime);
            this.#output.gain.cancelScheduledValues(this.startTime);
            super.stop(this.startTime);
            return this;
        }

        // Schedule release decay and update stopTime/status with tail end
        const endTime = releaseAtTime60(this.#output.gain, this.release, time);
        super.stop(endTime);
        return this;
    }

    /**
    .choke(time)
    Silences the tone by `time` (with a short anti-click fade when room allows)
    for clean voice stealing. Returns `this`.
    **/
    choke(time = this.context.currentTime) {
        if (this.startTime === undefined) return this;

        const now = this.context.currentTime;
        const at  = time > now ? time : now;

        // Existing release already ends by choke time: leave scheduled decay intact
        if (this.stopTime !== undefined && this.stopTime <= at) return this;

        // Choked before scheduled startTime: cancel cued frequency and attack
        if (at <= this.startTime) {
            this.#osc.frequency.cancelScheduledValues(this.startTime);
            this.#output.gain.cancelScheduledValues(this.startTime);
            super.stop(this.startTime);
            return this;
        }

        // Choked mid-tone: ramp gain to 0 over FADEDURATION before `at` when room allows
        const fadeStart = at - FADEDURATION;
        if (fadeStart > now && fadeStart > this.startTime) {
            this.#output.gain.cancelAndHoldAtTime(fadeStart);
            this.#output.gain.linearRampToValueAtTime(0, at);
        }
        else {
            this.#output.gain.cancelScheduledValues(at);
            this.#output.gain.setValueAtTime(0, at);
        }

        super.stop(at);
        return this;
    }

    static reset(node, args) {
        Playable.reset(node, args);
    }

    static config = {
        type:    { values: ["sine", "square", "sawtooth", "triangle", "custom"], display: 'icon' },
        detune:  { min: -100, max: 100, step: 1, unit: 'cent' },
        attack:  { min: 0, max: 30, law: 'log-72db', unit: 's' },
        release: { min: 0, max: 60, law: 'log-72db', unit: 's' }
    }
}

define(Tone.prototype, {
    type: { enumerable: true }
});
