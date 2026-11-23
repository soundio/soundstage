
import { toDrumName, toNoteNumber } from 'midi/note.js';
import spell     from 'sequence/modules/spell.js';
import parseGain from 'sequence/modules/parse/parse-gain.js';
import Event, { pool, free } from './event.js';

const BYTES   = Event.BYTES;
const BYTES16 = BYTES / 2;
const BYTES32 = BYTES / 4;
const BYTES64 = BYTES / 8;

export default class StartEvent extends Event {
    static [pool] = null;
    static [free] = null;

    get pitch() {
        return this.spell();
    }

    set pitch(pitch) {
        this.number = toNoteNumber(pitch);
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
        this.number += parseFloat(n);
        return this;
    }

    spell(key = 0) {
        // TODO drum notes?? Maybe key can be a sentinel for drum notes? null? 'drums'? 'percussion'?
        return key === 'drums' ?
            toDrumName(this.number) :
            spell(this.number, key) ;
    }

    toJSON() {
        const { events, index } = this;
        return [
            events.f64[BYTES64 * index],
            events.u32[BYTES32 * index + 2],
            events.f32[BYTES32 * index + 3],
            events.f32[BYTES32 * index + 4],
            events.u16[BYTES16 * index + 10]
            // Last byte reserved for note id
        ];
    }

    toString(key = 0) {
        return `${ super.toString() } start ${ (this.spell(key).length === 2 ? ' ' : '') + this.spell(key) } ${ this.gain }`;
    }
}
