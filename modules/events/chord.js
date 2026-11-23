
import { toRootNumber } from 'midi/note.js';
import { spellRoot }   from 'sequence/modules/spell.js';
import { stringify }   from 'sequence/modules/event/event.js';
import { toChordName } from 'sequence/modules/event/chord.js';
import Event, { pool, free } from './event.js';


const BYTES32 = Event.BYTES / 4;
const BYTES64 = Event.BYTES / 8;
const rslashextension = /^\{(\d{1,2})\}/;


export default class ChordEvent extends Event {
    static [pool] = null;
    static [free] = null;

    get root() {
        return spellRoot(this.number);
    }

    set root(pitch) {
        this.number = toRootNumber(pitch);
    }

    get number() {
        const { events, index } = this;
        return events.f32[BYTES32 * index + 3];
    }

    set number(number) {
        const { events, index } = this;
        events.f32[BYTES32 * index + 3] = number;
    }

    get hsid() {
        const { events, index } = this;
        return events.u32[BYTES32 * index + 4];
    }

    set hsid(hsid) {
        const { events, index } = this;
        events.u32[BYTES32 * index + 4] = hsid;
    }

    get duration() {
        const { events, index } = this;
        return events.f32[BYTES32 * index + 5];
    }

    set duration(duration) {
        const { events, index } = this;
        events.f32[BYTES32 * index + 5] = duration;
    }

    spell(key = 0) {
        const extension = toChordName(this.hsid);
        const slash     = rslashextension.exec(extension);

        // Spell slash chord
        if (slash) {
            const $0 = slash[0];
            const $1 = slash[1];
            const n  = parseInt($1, 10);
            return `${ spellRoot(this.number + n, key) }${ extension.slice($0.length) }${ spellRoot(this.number, key) }`;
        }

        // Spell chord
        return spellRoot(this.number, key) + extension;
    }

    toJSON() {
        const { events, index } = this;
        return [
            events.f64[BYTES64 * index],
            events.u32[BYTES32 * index + 2],
            events.f32[BYTES32 * index + 3],
            events.u32[BYTES32 * index + 4],
            events.f32[BYTES32 * index + 5]
        ];
    }

    toString(key = 0) {
        return `${ super.toString() } chord ${ this.spell(key) } ${ stringify(this.duration) }`;
    }
}
