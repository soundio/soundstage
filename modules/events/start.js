
import { toDrumName, toNoteName } from 'midi/note.js';
import spell     from 'sequence/modules/spell.js';
import parseGain from 'sequence/modules/parse/parse-gain.js';
import Event, { pool, free } from './event.js';

const BYTES   = Event.BYTES;
const BYTES16 = BYTES / 2;
const BYTES32 = BYTES / 4;

export default class StartEvent extends Event {
    static [pool] = null;
    static [free] = null;
    static BYTEMAP = [
        8, // beat
        2, // target id
        2, // type.ramp ("start.set")
        4, // frequency
        4  // gain
    ];

    isDrumNote = false;

    release() {
        this.isDrumNote = false;
        super.release();
    }

    get pitch() {
        return this.isDrumNote ?
            toDrumName(this.number) :
            toNoteName(this.number) ;
    }

    set pitch(pitch) {
        // TEMP. TODO! Stop SequenceIterator transposing drum notes.
        this.isDrumNote = typeof pitch !== 'number' && !rnotename.test(pitch);
        this.number = pitch;
    }

    get number() {
        const { events, index } = this;
        return events.f32[BYTES32 * index + 3];
    }

    set number(number) {
        const { events, index } = this;
        events.f32[BYTES32 * index + 3] = number;
    }

    get gain() {
        const { events, index } = this;
        return events.f32[BYTES32 * index + 4];
        // Crudely deal with rounding errors to get nice dB strings from Float32
        // dB(events.f32[BYTES32 * index + 4]).toFixed(5).replace(/\.?[0]+$/, '') + 'dB';
    }

    set gain(value) {
        const { events, index } = this;
        events.f32[BYTES32 * index + 4] = parseGain(value);
    }

    get attrs() {
        const { events, index } = this;
        return events.u16[BYTES16 * index + 10];
    }

    set attrs(attrs) {
        const { events, index } = this;
        events.u16[BYTES16 * index + 10] = attrs;
    }

    get id() {
        const { events, index } = this;
        return events.u8[BYTES * index + 23];
    }

    set id(id) {
        const { events, index } = this;
        events.u8[BYTES * index + 23] = id;
    }

    transpose(n) {
        if (!this.isDrumNote) this.number += parseFloat(n);
        return this;
    }

    spell(key = 0) {
        return this.isDrumNote ?
            toDrumName(this.number) :
            spell(this.number, key) ;
    }

    toJSON() {
        const array = [];
        let n = -1;
        while (this[++n] !== undefined) array.push(this[n]);
        return array;
    }

    toString(key = 0) {
        return `${ super.toString() } start ${ (this.spell(key).length === 2 ? ' ' : '') + this.spell(key) }${ this.gain === '-20dB' ? '' : ' ' + this.gain } ${ this.label ? ' | ' + this.label : '' }`;
    }
}
