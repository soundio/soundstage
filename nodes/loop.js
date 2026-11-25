
/**
Loop(context, settings, transport)
**/

import mod              from 'fn/mod.js';
import Playable         from '../modules/playable.js';
import { connect }      from '../modules/connect.js';
import requestBuffer    from '../modules/request-buffer.js';
import enumerableToJSON from '../modules/object/enumerable-to-json.js';
import { log }          from '../modules/log.js';


const define       = Object.defineProperties;
const FADEDURATION = 0.004;

const props = {
    buffer: { enumerable: false, writable: true },
    source: { enumerable: false, writable: true }
};

export default class Loop extends Playable {
    #rateinput;
    #rate;
    #gain;
    #output;
    #src;

    constructor(context, settings = {}) {
        super(context);

        // Rate scaling chain: gain (y = x / 32) -> waveshaper (y = 32x - 1)
        const rateinput = this.#rateinput = new GainNode(context, { gain: 1 / 32 });
        const rate      = this.#rate      = new WaveShaperNode(context, {
            curve:      new Float32Array([-33, 31]),
            oversample: '4x'
        });

        // Audio gain -> stereo panner output chain
        const gain   = this.#gain   = new GainNode(context, { gain: settings.gain ?? 0 });
        const output = this.#output = new StereoPannerNode(context, { pan: settings.pan ?? 0 });

        connect(rateinput, rate);
        connect(gain, output);

        // Expose rateinput (non-enumerable) and AudioParams gain/pan (enumerable)
        define(this, {
            buffer:    props.buffer,
            source:    props.source,
            rateinput: { value: rateinput },
            gain:      { value: gain.gain,  enumerable: true },
            pan:       { value: output.pan, enumerable: true }
        });

        log('Loop', 'settings', `beats ${ settings.beats } offset time ${ settings.recordOffset } buffer length ${ settings.buffer && settings.buffer.length }`);

        this.buffer      = settings.buffer;
        this.src         = settings.src;
        this.beats       = settings.beats;

        // The time through loop duration that marks position of beat 0
        this.recordOffset = settings.recordOffset || 0;

        // Set rate gain for incoming rate feed
        const rateinvert = this.duration / this.beats;
        rateinput.gain.value = rateinvert / 32;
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
        this.#rateinput.disconnect();
        this.#rate.disconnect();
        this.#gain.disconnect();
        this.#output.disconnect();
        return this;
    }

    get duration() {
        return this.buffer.duration;
    }

    start(time) {
        super.start(time);

        const gainNode = this.#gain;
        const source   = new AudioBufferSourceNode(this.context, {
            buffer:       this.buffer,
            loop:         true,
            loopStart:    0,
            loopEnd:      this.buffer.duration,
            playbackRate: 1
        });

        // Connect transport rate to source rate and source to gain bus
        connect(this.#rate, source.playbackRate);
        connect(source, gainNode);

        // If we are scheduling to start in the past offset the playback
        const offset = this.startTime < this.context.currentTime ?
            this.context.currentTime - this.startTime :
            0 ;

        // Don't forget this loops offset to sync it with
        const startOffset = mod(this.duration, this.recordOffset + offset);

        log('Loop', `start() current ${ this.context.currentTime.toFixed(3) } .startTime ${ this.startTime.toFixed(3) } .recordOffset ${ this.recordOffset.toFixed(3) } recordOffset     ${ startOffset.toFixed(3) }`);

        source.start(this.startTime, startOffset);

        // Schedule a gain fade in
        if (FADEDURATION) {
            gainNode.gain.setValueAtTime(0, this.startTime);
            gainNode.gain.linearRampToValueAtTime(1, this.startTime + FADEDURATION);
        }

        this.source = source;
        return this;
    }

    stop(time) {
        super.stop(time);

        // Schedule a gain fade out
        if (FADEDURATION && this.stopTime > this.context.currentTime) {
            this.#gain.gain.setValueAtTime(1, this.stopTime - FADEDURATION);
            this.#gain.gain.linearRampToValueAtTime(0, this.stopTime);
        }

        this.source.stop(this.stopTime);
        return this;
    }

    get src() {
        return this.#src;
    }

    set src(src) {
        if (!src) return;

        const url      = new URL(src);
        const context  = this.context;

        this.#src = url;

        requestBuffer(context, url)
        .then((buffer) => {
            this.buffer = buffer;
            if (window.DEBUG) log('Loop', 'loaded', url);
        })
        .catch((error) => {
            if (window.DEBUG) log('Loop', 'load failed', url);
        });
    }

    async saveAudioBuffers(requestURL) {
        // If it has a src url, it's already saved
        if (this.src) return;
        // Request a url for this buffer
        const src = await requestURL(this.buffer);

        if (!src || typeof src !== 'string') {
            throw new Error('requestURL() must return a promise of a URL');
        }

        this.src = src;
    }

    toJSON() {
        if (this.buffer && !this.src) {
            console.warn('Loop - unsaved audio buffer');
            return null;
        }

        return enumerableToJSON(this);
    }

    static config = {};
}

define(Loop.prototype, {
    src: { enumerable: true }
});
