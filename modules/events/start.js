
import dB        from 'fn/to-db.js';
import { toDrumName, toNoteNumber } from 'midi/note.js';
import { TYPES } from 'sequence/modules/event/types.js';
import spell     from 'sequence/modules/spell.js';
import parseGain from 'sequence/modules/parse/parse-gain.js';
import Event, { pool, free } from './event.js';

const define  = Object.defineProperties;
const BYTES   = Event.BYTES;
const BYTES16 = BYTES / 2;
const BYTES32 = BYTES / 4;

export default class StartEvent extends Event {
    static [pool] = null;
    static [free] = null;

    // Direct numeric accessors: [2] pitch, [3] linear gain, [4] attrs
    get [2]() {
        const { events, index } = this;
        return events.f32[BYTES32 * index + 3];
    }

    set [2](number) {
        const { events, index } = this;
        events.f32[BYTES32 * index + 3] = number;
    }

    get [3]() {
        const { events, index } = this;
        return events.f32[BYTES32 * index + 4];
    }

    set [3](number) {
        const { events, index } = this;
        events.f32[BYTES32 * index + 4] = number;
    }

    get [4]() {
        const { events, index } = this;
        return events.u16[BYTES16 * index + 10];
    }

    set [4](attrs) {
        const { events, index } = this;
        events.u16[BYTES16 * index + 10] = attrs;
    }

    // Interpreted named accessors matching sequence/modules/event/note.js
    get pitch() {
        return this.spell();
    }

    set pitch(pitch) {
        this[2] = toNoteNumber(pitch);
    }

    get number() {
        return this[2];
    }

    set number(number) {
        this[2] = toNoteNumber(number);
    }

    get gain() {
        // Crudely deal with rounding errors to get nice dB strings from Float32
        return dB(this[3]).toFixed(5).replace(/\.?[0]+$/, '') + 'dB';
    }

    set gain(value) {
        this[3] = parseGain(value);
    }

    get attrs() {
        return this[4];
    }

    set attrs(attrs) {
        this[4] = attrs;
    }

    transpose(n) {
        this[2] += parseFloat(n);
        return this;
    }

    spell(key = 0) {
        // TODO drum notes?? Maybe key can be a sentinel for drum notes? null? 'drums'? 'percussion'?
        return key === 'drums' ?
            toDrumName(this[2]) :
            spell(this[2], key) ;
    }

    toString(key = 0) {
        return `${ super.toString() } start ${ (this.spell(key).length === 2 ? ' ' : '') + this.spell(key) } ${ this.gain }`;
    }
}

define(StartEvent.prototype, {
    1:    { value: TYPES.start },
    type: { value: 'start' }
});
