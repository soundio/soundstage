
import { toRootName, toRootNumber } from 'midi/note.js';
import { TYPES }       from 'sequence/modules/event/types.js';
import { spellRoot }   from 'sequence/modules/spell.js';
import { stringify }   from 'sequence/modules/event/event.js';
import { toChordName, toChordHSID } from 'sequence/modules/event/chord.js';
import Event, { pool, free } from './event.js';


const define  = Object.defineProperties;
const BYTES32 = Event.BYTES / 4;
const rslashextension = /^\{(\d{1,2})\}/;


export default class ChordEvent extends Event {
    static [pool] = null;
    static [free] = null;

    // Direct numeric accessors: [2] root pitch class, [3] u32 HSID, [4] duration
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
        return events.u32[BYTES32 * index + 4];
    }

    set [3](hsid) {
        const { events, index } = this;
        events.u32[BYTES32 * index + 4] = hsid;
    }

    get [4]() {
        const { events, index } = this;
        return events.f32[BYTES32 * index + 5];
    }

    set [4](duration) {
        const { events, index } = this;
        events.f32[BYTES32 * index + 5] = duration;
    }

    // Interpreted named accessors matching sequence/modules/event/chord.js
    get root() {
        return toRootName(this[2]);
    }

    set root(pitch) {
        this[2] = toRootNumber(pitch);
    }

    get extension() {
        return toChordName(this[3]);
    }

    set extension(name) {
        this[3] = toChordHSID(name);
    }

    get duration() {
        return this[4];
    }

    set duration(duration) {
        this[4] = parseFloat(duration);
    }

    transpose(n) {
        // Wrap transposed root into pitch-class range 0..11
        const r = (this[2] + Math.round(n)) % 12;
        this[2] = r < 0 ? r + 12 : r;
        return this;
    }

    spell(key = 0) {
        const extension = toChordName(this[3]);
        const slash     = rslashextension.exec(extension);

        // Spell slash chord
        if (slash) {
            const $0 = slash[0];
            const $1 = slash[1];
            const n  = parseInt($1, 10);
            return `${ spellRoot(this[2] + n, key) }${ extension.slice($0.length) }${ spellRoot(this[2], key) }`;
        }

        // Spell chord
        return spellRoot(this[2], key) + extension;
    }

    toString(key = 0) {
        return `${ super.toString() } chord ${ this.spell(key) } ${ stringify(this[4]) }`;
    }
}

define(ChordEvent.prototype, {
    1:    { value: TYPES.chord },
    type: { value: 'chord' }
});
