
import { TYPES, TYPENAMES } from 'sequence/modules/event/types.js';
import Event          from './events/event.js';
import ControlEvent   from './events/control.js';
import ChordEvent     from './events/chord.js';
import StartEvent     from './events/start.js';
import StopEvent      from './events/stop.js';

/**
Events(bufferSize, maxSize)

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
chord    beat   target  7       root            hsid            duration
         -----------------------------------------------------------------------
control  beat   target  address -               value           duration
         -----------------------------------------------------------------------
reserved beat   target  >=65280 -               value           duration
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



function allocateIndex(events) {
    const i = events.size;

    if (i >= events.bufferSize) {
        const buffer = events.buffer;
        const bytes  = Math.min(buffer.byteLength * 2 || BYTES * DEFAULT_SIZE, buffer.maxByteLength);
        if (bytes <= buffer.byteLength) throw new RangeError(`Events buffer full - ${ buffer.maxByteLength / BYTES } events`);
        buffer.resize(bytes);
        events.bufferSize = bytes / BYTES;
    }

    events.size = i + 1;
    return i;
}


export default class Events {
    constructor(bufferSize = DEFAULT_SIZE, maxSize = MAX_SIZE) {
        this.buffer     = new ArrayBuffer(BYTES * bufferSize, { maxByteLength: BYTES * maxSize });
        this.bufferSize = bufferSize;
        this.size       = 0;
        this.u8         = new Uint8Array(this.buffer);
        //this.i8         = new Int8Array(this.buffer);
        this.u16        = new Uint16Array(this.buffer);
        //this.i16        = new Int16Array(this.buffer);
        this.u32        = new Uint32Array(this.buffer);
        //this.i32        = new Int32Array(this.buffer);
        this.u64        = new BigUint64Array(this.buffer);
        this.f32        = new Float32Array(this.buffer);
        this.f64        = new Float64Array(this.buffer);
    }

    /**
    .at(index)
    .beatAt(index)
    .typeAt(index)
    .targetAt(index)
    .addressAt(index)
    Get data from event at `index`.
    **/

    at(index) {
        // Get 2 byte address
        const type  = this.typeAt(index);
        const Event = this.constructor[type];
        if (!Event) throw new Error(`Events unsupported type "${ type }"`);

        // Get event view into current index
        return Event.at(this, index);
    }

    beatAt(index) {
        if (index < 0 || index >= this.size) throw new RangeError(`Events index ${ index } out of bounds 0-${ this.size - 1 }`);
        return this.f64[BYTES64 * index];
    }

    targetAt(index) {
        if (index < 0 || index >= this.size) throw new RangeError(`Events index ${ index } out of bounds 0-${ this.size - 1 }`);
        return this.u16[BYTES16 * index + 4];
    }

    addressAt(index) {
        if (index < 0 || index >= this.size) throw new RangeError(`Events index ${ index } out of bounds 0-${ this.size - 1 }`);
        return this.u16[BYTES16 * index + 5];
    }

    typeAt(index) {
        const address = this.addressAt(index);
        return address < 16 ? TYPENAMES[address] :
            // 0x0010..0xFEFF Address is a param.curve event
            address < 65280 ? 'control' :
            // 0xFF00..0xFFFF Address is a note id - find note! The job of a control event, I fear.
            'control' ;
    }

    /**
    .copy(readIndex, writeIndex)
    Copies the event at `readIndex` to `writeIndex` or to the end of the buffer
    if `writeIndex` is not given, then returns the index of the copy.
    **/

    copy(i, j = this.size) {
        const size = this.size;

        // Read index i is -ve or too big
        if (i < 0 || i >= size) {
            throw new RangeError(`Events() index ${ i } out of bounds 0-${ size - 1 }`);
        }

        // Write index is the same as read index, do nothing
        if (i === j) return i;

        // Write index j is at end of buffer, allocate buffer size
        if (j === size) {
            j = allocateIndex(this);
        }
        // Write index j is -ve or too big
        else if (j < 0 || j > size) {
            throw new RangeError(`Events() index ${ j } out of bounds 0-${ size }`);
        }

        const u64     = this.u64;
        const read64  = BYTES64 * i;
        const write64 = BYTES64 * j;

        // Copy all 24 bytes bit-exact via 64-bit integers (avoids NaN canonicalisation)
        u64[write64]     = u64[read64];
        u64[write64 + 1] = u64[read64 + 1];
        u64[write64 + 2] = u64[read64 + 2];

        return j;
    }

    /**
    .copyFrom(source, readIndex, writeIndex)
    Copies the event at `readIndex` from `source` to `writeIndex` on this buffer
    (or appends to the end if `writeIndex` is not given), returning the index of
    the copy.
    **/

    copyFrom(source, i, j = this.size) {
        const sourceSize = source.size;

        // Read index i is -ve or too big for source
        if (i < 0 || i >= sourceSize) {
            throw new RangeError(`Events() source index ${ i } out of bounds 0-${ sourceSize - 1 }`);
        }

        // Same buffer and same index, do nothing
        if (source === this && i === j) return i;

        const size = this.size;

        // Write index j is at end of buffer, allocate buffer size
        if (j === size) {
            j = allocateIndex(this);
        }
        // Write index j is -ve or too big
        else if (j < 0 || j > size) {
            throw new RangeError(`Events() index ${ j } out of bounds 0-${ size }`);
        }

        const read    = source.u64;
        const write   = this.u64;
        const read64  = BYTES64 * i;
        const write64 = BYTES64 * j;

        // Copy all 24 bytes bit-exact via 64-bit integers (avoids NaN canonicalisation)
        write[write64]     = read[read64];
        write[write64 + 1] = read[read64 + 1];
        write[write64 + 2] = read[read64 + 2];

        return j;
    }

    /**
    .release()
    Releases all temporary pooled event view objects attached to this events
    buffer.
    **/

    release() {
        // Makes writes start at the beginning again
        this.size = 0;
        // Releases events back into their linked pools
        this.constructor.control.release();
        this.constructor.chord.release();
        this.constructor.start.release();
        this.constructor.stop.release();
    }

    /**
    .writeStart(beat, target, pitch, gain, attrs, id)
    .writeStop(beat, target, pitch, gain, attrs, id)
    .writeChord(beat, target, root, hsid, duration)
    .writeControl(beat, target, address, value, duration)
    Write event data to buffer.
    **/

    writeStart(beat, target, pitch, gain, attrs = 0, id = 0) {
        const i      = allocateIndex(this);
        const base8  = BYTES * i;
        const base16 = BYTES16 * i;
        const base32 = BYTES32 * i;

        this.f64[BYTES64 * i] = beat;
        this.u16[base16 + 4]  = target;
        this.u16[base16 + 5]  = TYPES.start;
        this.f32[base32 + 3]  = pitch;
        this.f32[base32 + 4]  = gain;
        this.u16[base16 + 10] = attrs;
        this.u8[base8 + 22]   = 0;
        this.u8[base8 + 23]   = id;

        return i;
    }

    writeStop(beat, target, pitch, gain, attrs = 0, id = 0) {
        const i      = allocateIndex(this);
        const base8  = BYTES * i;
        const base16 = BYTES16 * i;
        const base32 = BYTES32 * i;

        this.f64[BYTES64 * i] = beat;
        this.u16[base16 + 4]  = target;
        this.u16[base16 + 5]  = TYPES.stop;
        this.f32[base32 + 3]  = pitch;
        this.f32[base32 + 4]  = gain;
        this.u16[base16 + 10] = attrs;
        this.u8[base8 + 22]   = 0;
        this.u8[base8 + 23]   = id;

        return i;
    }

    writeChord(beat, target, root, hsid, duration = 0) {
        const i      = allocateIndex(this);
        const base16 = BYTES16 * i;
        const base32 = BYTES32 * i;

        this.f64[BYTES64 * i] = beat;
        this.u16[base16 + 4]  = target;
        this.u16[base16 + 5]  = TYPES.chord;
        this.f32[base32 + 3]  = root;
        this.u32[base32 + 4]  = hsid;
        this.f32[base32 + 5]  = duration;

        return i;
    }

    writeControl(beat, target, address, value = 0, duration = 0) {
        const i      = allocateIndex(this);
        const base16 = BYTES16 * i;
        const base32 = BYTES32 * i;

        this.f64[BYTES64 * i] = beat;
        this.u16[base16 + 4]  = target;
        this.u16[base16 + 5]  = address;
        this.f32[base32 + 3]  = 0;
        this.f32[base32 + 4]  = value;
        this.f32[base32 + 5]  = duration;

        return i;
    }

    // Event pools
    static control = ControlEvent;
    static chord   = ChordEvent;
    static start   = StartEvent;
    static stop    = StopEvent;
}
