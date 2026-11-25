
/**
Envelope(context, settings)

```js
const envelope = stage.createNode('envelope', {
    // An array of param events describing a attack curve
    attack: [
        [0.01, 'linear', 1]
    ],

    // An array of param events describing a release curve
    release: [
        [0, 'target', 0, 0.2]
    ],

    gain: 1,
    rate: 1
});
```

<p class="warn">
Take care not to connect an envelope directly to your outputs – expecially if
you have expensive speakers attached. They are capable of producing DC signal.
</p>
**/

import Playable    from '../modules/playable.js';
import { connect } from '../modules/connect.js';
import { t60 }     from '../modules/constants.js';
import { schedule } from '../modules/param.js';

const define       = Object.defineProperties;

// Duration in seconds of the anti-click fade scheduled when choking an active
// envelope before a stolen voice is reused.
const FADEDURATION = 0.004;

const properties = {
    /** .attack
    An array of param events describing an arbitrary attack curve for the
    envelope. Param events have the form [time, type, value] (or if type is
    `'target'`, [time, type, value, duration]), where `time` is the time since
    the time passed to `.start(time)`.

    The default envelope value at time `0` is `0`.
    **/

    attack:  { writable: true, enumerable: true },

    /** .release
    An array of param events describing the release curve of the envelope. Param
    events have the form [time, type, value] (or if type is `'target'`
    [time, type, value, duration]), where `time` is the time since the time
    passed to `.stop(time)`.

    Values are scaled to the current value of the envelope – if the attack
    envelope decays to a value of `0.5`, say, by the scheduled stop time, all
    values in the release envelope are multiplied by `0.5`. The last event
    should have a value of `0`, otherwise the envelope will never stop.
    **/

    release: { writable: true, enumerable: true },

    /** .gain
    A float, nominally in the rage `0–1`, that is read on `.start()` to
    determine the gain to apply to the curve.
    **/

    gain:    { writable: true, enumerable: true },

    /** .rate
    A float that is read on `.start()` or `.stop()` to determine the rate of
    playback to apply to the curve.
    **/

    rate:    { writable: true, enumerable: true }
};

const defaults = {
    attack:  [
        // Ramp to 1 in 18ms
        [0,     'target', Math.E / (Math.E - 1), 0.018],
        [0.018, 'set',    1]
    ],
    release: [
        // Ramp to -60dB in 120ms
        [0, 'target', 0, 0.12 / t60]
    ],
    offset:  0,
    gain:    1,
    rate:    1
};

export default class Envelope extends Playable {
    #constant;
    #output;

    constructor(context, settings = defaults) {
        super(context);

        // Create DC constant -> output gain chain
        const constant = this.#constant = new ConstantSourceNode(context, { offset: 0 });
        const output   = this.#output   = new GainNode(context, { gain: 1, channelCount: 1 });
        connect(constant, output);

        this.attack  = settings.attack  ?? defaults.attack.slice();
        this.release = settings.release ?? defaults.release.slice();
        this.gain    = settings.gain    ?? defaults.gain;
        this.rate    = settings.rate    ?? defaults.rate;

        constant.start(context.currentTime);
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
        this.#constant.stop();
        this.#constant.disconnect();
        this.#output.disconnect();
        return this;
    }

    /**
    .start(time)
    Start playback of envelope at `time`.
    Returns envelope.
    **/
    start(time) {
        // Update this.startTime
        super.start(time);

        if (!this.attack || this.attack.length === 0) return this;

        // Reset offset, used for attack, to 0, and output gain, used for
        // release phase, to 1
        const c = this.#constant;
        const o = this.#output;

        c.offset.setValueAtTime(0, this.startTime);
        o.gain.setValueAtTime(1, this.startTime);

        // Cue attack phase on offset
        schedule(c.offset, this.startTime, this.attack, this.rate, this.gain);
        return this;
    }

    /**
    .stop(time)
    Stop playback of envelope at `time`.
    Returns envelope.
    **/
    stop(time = this.context.currentTime) {
        const c = this.#constant;
        const o = this.#output;

        // Stopped before scheduled startTime: cancel cued attack/gain silently
        if (time <= this.startTime) {
            c.offset.cancelScheduledValues(this.startTime);
            o.gain.cancelScheduledValues(this.startTime);
            super.stop(this.startTime);
            return this;
        }

        if (!this.release || this.release.length === 0) {
            super.stop(time);
            return this;
        }

        // Arrest attack phase at stop time
        c.offset.cancelAndHoldAtTime(time);

        // Cue release phase on gain and update stopTime/status to include release tail
        const endTime = schedule(o.gain, time, this.release, this.rate, 1);
        super.stop(endTime);
        return this;
    }

    /**
    .choke(time)
    Silences the envelope by `time` (using a short anti-click fade when room
    allows) for clean voice stealing. Returns `this`.
    **/
    choke(time = this.context.currentTime) {
        if (this.startTime === undefined) return this;

        const now = this.context.currentTime;
        const at  = time > now ? time : now;

        // Existing release already ends by choke time: nothing to cut
        if (this.stopTime !== undefined && this.stopTime <= at) return this;

        const c = this.#constant;
        const o = this.#output;

        // Choked before scheduled startTime: cancel cued attack/gain cleanly
        if (at <= this.startTime) {
            c.offset.cancelScheduledValues(this.startTime);
            o.gain.cancelScheduledValues(this.startTime);
            super.stop(this.startTime);
            return this;
        }

        // Choked mid-envelope: fade output gain to 0 by `at` when room allows
        const fadeStart = at - FADEDURATION;
        if (fadeStart > now && fadeStart > this.startTime) {
            c.offset.cancelAndHoldAtTime(fadeStart);
            o.gain.cancelAndHoldAtTime(fadeStart);
            o.gain.linearRampToValueAtTime(0, at);
        }
        else {
            c.offset.cancelScheduledValues(at);
            c.offset.setValueAtTime(0, at);
            o.gain.cancelScheduledValues(at);
            o.gain.setValueAtTime(0, at);
        }

        super.stop(at);
        return this;
    }

    static config = {
        gain:    { min: 0.25,   max: 4,  law: 'log' },
        rate:    { min: 0.0625, max: 16, law: 'log' },
        attack:  { display: 'envelope' },
        release: { display: 'envelope' }
    }
}
