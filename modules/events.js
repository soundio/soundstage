
import { TYPENAMES } from 'sequence/modules/event/types.js';
import Event         from './events/event.js';
import ControlEvent from './events/control.js';
import ChordEvent   from './events/chord.js';
import StartEvent   from './events/start.js';
import StopEvent    from './events/stop.js';

/**
Events()

A buffer of events encoded as a flat ArrayBuffer of 24-byte strides.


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


const BYTES   = Event.BYTES;
const BYTES16 = BYTES / 2;
const BYTES32 = BYTES / 4;
const BYTES64 = BYTES / 8;
const DEFAULT_SIZE = 512;
const MAX_SIZE     = 16384;


export class Events {
    constructor(bufferSize = DEFAULT_SIZE, maxSize = MAX_SIZE) {
        this.buffer     = new ArrayBuffer(BYTES * bufferSize, { maxByteLength: BYTES * maxSize });
        this.bufferSize = bufferSize;
        this.size       = 0;
        this.u8         = new Uint8Array(this.buffer);
        this.i8         = new Int8Array(this.buffer);
        this.u16        = new Uint16Array(this.buffer);
        this.i16        = new Int16Array(this.buffer);
        this.u32        = new Uint32Array(this.buffer);
        this.i32        = new Int32Array(this.buffer);
        this.f32        = new Float32Array(this.buffer);
        this.f64        = new Float64Array(this.buffer);
    }

    at(index) {
        if (index < 0 || index >= this.size) {
            throw new RangeError('Events.at(' + index + ') out of bounds (0..' + (this.size - 1) + ')');
        }

        // Get 2 byte address
        const address = this.u16[BYTES16 * index + 5];

        // 0x0000..0x000F: non-control event types (note=2, rate=4, chord=7, start=9, stop=10)
        const Event = address < 16 ? this.constructor[TYPENAMES[address]] :
            // 0x0010..0xFEFF Address is a param.curve event
            address < 65280 ? this.constructor.control :
            // 0xFF00..0xFFFF Address is a note id - find note! The job of a control event, I fear.
            this.constructor.control ;

        if (!Event) throw new Error('Events.at() unsupported address ' + address);

        return Event.at(this, index);
    }

    reset() {
        // Makes writes start at the beginning again
        this.size = 0;
        // Releases events back into their linked pools
        // TODO: Should be bound to Frames.each() !!!
        this.constructor.control.release();
        this.constructor.chord.release();
        this.constructor.start.release();
        this.constructor.stop.release();
    }

    write(time, target, address, value1 = 0, value2 = 0, value3 = 0) {
        const i = this.size;

        if (i >= this.bufferSize) {
            const buffer    = this.buffer;
            const nextBytes = Math.min(buffer.byteLength * 2 || BYTES * DEFAULT_SIZE, buffer.maxByteLength);
            if (nextBytes <= buffer.byteLength) {
                throw new RangeError('Events buffer full (' + (buffer.maxByteLength / BYTES) + ' events)');
            }
            buffer.resize(nextBytes);
            this.bufferSize = nextBytes / BYTES;
        }

        const base16 = BYTES16 * i;
        const base32 = BYTES32 * i;

        this.f64[BYTES64 * i] = time;     // beat (or time)
        this.u16[base16 + 4]  = target;  // target id
        this.u16[base16 + 5]  = address; // type / address
        this.f32[base32 + 3]  = value1;  // slot 1
        this.f32[base32 + 4]  = value2;  // slot 2
        this.f32[base32 + 5]  = value3;  // slot 3
        this.size = i + 1;

        return i;
    }

    // Event pools
    static control = ControlEvent;
    static chord   = ChordEvent;
    static start   = StartEvent;
    static stop    = StopEvent;
}
