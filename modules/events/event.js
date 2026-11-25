
import { TYPES, TYPENAMES } from 'sequence/modules/event/types.js';

/**
Event()
An event is a view into an index on an Events buffer. The class is a pool of
events, some of which are free to be bound to an events buffer.


Event:
--------------------------------------------------------------------------------
Bytes    0      8   9   10  11  12  13  14  15  16  17  18  19  20  21  22  23
16       0      4       5       6       7       8       9       10      11
32       0      2               3               4               5
64       0      1                               2
--------------------------------------------------------------------------------
         beat   target  type    -       -       -       -       -       -
--------------------------------------------------------------------------------
*note    beat   target  2       pitch           gain            duration
         -----------------------------------------------------------------------
start    beat   target  9       pitch           gain            attrs   -   id
         -----------------------------------------------------------------------
stop     beat   target  10      pitch           gain            attrs   -   id
         -----------------------------------------------------------------------
chord    beat   target  7       root            hsid            duration
         -----------------------------------------------------------------------
control  beat   target  address -       -       value           duration
         -----------------------------------------------------------------------
reserved beat   target  >=65280 -       -       value           duration
         -----------------------------------------------------------------------
*rate    beat   target  4       curve   -       value           duration
--------------------------------------------------------------------------------
*these events appear in storage of data only, not live routing


Address:
-----------------------------
Bytes    0    -    1    -
-----------------------------
types    0              0-15    (Reserved for event type)
address  param          curve
note-id  255       0-255        (Reserved for addressable notes)
-----------------------------
**/

const BYTES   = 24;
const BYTES16 = BYTES / 2;
const BYTES64 = BYTES / 8;

export const pool = Symbol('pool');
export const free = Symbol('free');

export default class Event {
    static BYTES = BYTES;

    [pool] = null;
    [free] = null;

    events = null;
    index  = -1;

    /* Properties */

    get [0]() {
        const { events, index } = this;
        return events.f64[BYTES64 * index];
    }

    set [0](number) {
        const { events, index } = this;
        events.f64[BYTES64 * index] = number;
    }

    get [1]() {
        const { events, index } = this;
        const addr = events.u16[BYTES16 * index + 5];
        return addr < 16 ? addr : TYPES.control ;
    }

    get beat() {
        return this[0];
    }

    set beat(number) {
        this[0] = parseFloat(number);
    }

    get type() {
        return TYPENAMES[this[1]];
    }

    get target() {
        const { events, index } = this;
        return events.u16[BYTES16 * index + 4];
    }

    set target(target) {
        const { events, index } = this;
        events.u16[BYTES16 * index + 4] = target;
    }

    /* Transform */

    displace(n) {
        this[0] += parseFloat(n);
        return this;
    }

    transpose() {
        return this;
    }

    /* Manage */

    copy() {
        const { events, index } = this;
        const i = events.copy(index);
        // Return event object at new index
        return Events.at(events, i);
    }

    release() {
        if (!this.events) return this;
        const Constructor = this.constructor;
        this.events = null;
        this.index  = -1;
        this[free]  = Constructor[free];
        Constructor[free] = this;
        return this;
    }

    /* Export */

    toJSON() {
        const array = [];
        let n = -1;
        while (this[++n] !== undefined) array.push(this[n]);
        return array;
    }

    toString() {
        return `${ this[0].toFixed(4) }`;
    }

    // Enable event views to be spread or iterated like sequence events
    *[Symbol.iterator]() {
        let i = -1;
        while (this[++i] !== undefined) yield this[i];
    }

    /* Static */

    static release() {
        let event = this;
        while (event = event[pool]) event.release();
    }

    static at(events, index) {
        let event = this[free];
        if (event) {
            // Unlink event from this
            this[free]  = event[free];
            event[free] = null;
        }
        else {
            event = new this();
            event[pool] = this[pool];
            this[pool]  = event;
        }

        event.events = events;
        event.index  = index;
        return event;
    }
}
