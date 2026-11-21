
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
chord    beat   target  7       pitch           hsid            duration
         -----------------------------------------------------------------------
control  beat   target  address -               value           duration
         -----------------------------------------------------------------------
reserved beat   target  >25280  -               value           duration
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

    get beat() {
        return this.events.f64[BYTES64 * this.index];
    }

    set beat(beat) {
        this.events.f64[BYTES64 * this.index] = beat;
    }

    get target() {
        return this.events.u16[BYTES16 * this.index + 4];
    }

    set target(target) {
        this.events.u16[BYTES16 * this.index + 4] = target;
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

    toString() {
        const { events, index } = this;
        return `${ events.f64[BYTES64 * index].toFixed(4) }`;
    }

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
