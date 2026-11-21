
import {
    assertEquals as equals,
    assertStrictEquals as is,
    assertThrows as throws
} from 'jsr:@std/assert@1';

import { packAddress } from 'sequence/modules/event/address.js';
import { Events }      from '../events.js';
import Event           from './event.js';
import StartEvent      from './start.js';
import StopEvent       from './stop.js';
import ControlEvent    from './control.js';
import ChordEvent      from './chord.js';


Deno.test('Events() defaults and custom capacity', () => {
    const a = new Events();
    is(a.bufferSize, 512);
    is(a.size, 0);
    is(a.buffer.byteLength, 512 * Event.BYTES);
    is(a.buffer.maxByteLength, 16384 * Event.BYTES);

    const b = new Events(4, 16);
    is(b.bufferSize, 4);
    is(b.buffer.byteLength, 4 * Event.BYTES);
    is(b.buffer.maxByteLength, 16 * Event.BYTES);
});

Deno.test('Events.write() resizes buffer and throws when full', () => {
    const events = new Events(4, 16);

    for (let i = 0; i < 16; i++) {
        const idx = events.write(i * 0.25, 1, packAddress(7, 1), 0, i / 16, 0.1);
        is(idx, i);
    }

    is(events.size, 16);
    is(events.bufferSize, 16);
    is(events.buffer.byteLength, 16 * Event.BYTES);

    throws(
        () => events.write(99, 1, packAddress(7, 1), 0, 1, 0),
        RangeError
    );
});

Deno.test('Events.at() bounds and unsupported address errors', () => {
    const events = new Events(4, 16);
    events.write(0, 0, 0, 0, 0, 0);

    throws(() => events.at(-1), RangeError);
    throws(() => events.at(1),  RangeError);
    throws(() => events.at(0),  Error);
});

Deno.test('Events.at() ControlEvent read and write-through', () => {
    const events = new Events(4, 16);
    events.write(1.5, 2, packAddress(7, 1), 0, 0.5, 0.25);

    const control = events.at(0);
    is(control instanceof ControlEvent, true);
    is(control.beat, 1.5);
    is(control.target, 2);
    is(control.address, packAddress(7, 1));
    is(control.param, 'gain');
    is(control.curve, 'linear');
    is(control.value, 0.5);
    is(control.duration, 0.25);

    // Mutate through view and confirm buffer updates
    control.beat     = 3.25;
    control.target   = 9;
    control.address  = packAddress(74, 2);
    control.value    = 880;
    control.duration = 0.75;
    control.release();

    const again = events.at(0);
    is(again, control);
    is(again.beat, 3.25);
    is(again.target, 9);
    is(again.param, 'frequency');
    is(again.curve, 'exponential');
    is(again.value, 880);
    is(again.duration, 0.75);

    // Set by string name and by numeric id
    again.param = 'cutoff';
    again.curve = 'target';
    is(again.param, 'cutoff');
    is(again.curve, 'target');
    is(again.address, packAddress(160, 3));

    again.param = 10;
    again.curve = 5;
    is(again.param, 'pan');
    is(again.curve, 'hold');

    // Boundary and out-of-range guards
    again.param = 1;
    again.param = 4079;
    again.curve = 0;
    again.curve = 6;
    throws(() => { again.param = 'notAParam'; }, Error);
    throws(() => { again.curve = 'notACurve'; }, Error);
    throws(() => { again.param = 0; }, RangeError);
    throws(() => { again.param = 4080; }, RangeError);
    throws(() => { again.param = -1; }, RangeError);
    throws(() => { again.param = NaN; }, RangeError);
    throws(() => { again.curve = -1; }, RangeError);
    throws(() => { again.curve = 7; }, RangeError);
    throws(() => { again.curve = 16; }, RangeError);
    throws(() => { again.address = 9; }, RangeError);
    throws(() => { again.address = 0xFF00; }, RangeError);
    throws(() => { again.address = (7 << 4) | 7; }, RangeError);

    again.release();
});

Deno.test('Events.at() StartEvent, StopEvent, ChordEvent dispatch', () => {
    const events = new Events(4, 16);
    events.write(1.0, 3, 9,  60, 0.5);
    events.write(2.0, 3, 10, 60, 0);
    events.write(4.0, 1, 7,  60, 0, 2);

    const start = events.at(0);
    is(start instanceof StartEvent, true);
    is(start.beat, 1.0);
    is(start.target, 3);
    is(start.number, 60);
    is(start.gain, 0.5);
    start.attrs = 0x1234;
    start.id    = 42;
    is(start.attrs, 0x1234);
    is(start.id, 42);
    is(start.pitch, 'C4');

    const stop = events.at(1);
    is(stop instanceof StopEvent, true);
    is(stop.beat, 2.0);
    is(stop.number, 60);

    const chord = events.at(2);
    is(chord instanceof ChordEvent, true);
    is(chord.beat, 4.0);
    is(chord.pitch, 60);
    chord.hsid = 2183170082;
    is(chord.hsid, 2183170082);
    is(chord.duration, 2);

    events.reset();
});

Deno.test('Event pool LIFO recycling, double-release, and isolation', () => {
    const ev1 = new Events(4, 16);
    const ev2 = new Events(4, 16);

    ev1.write(0, 1, packAddress(7, 0), 0, 0.1);
    ev1.write(1, 1, packAddress(7, 0), 0, 0.2);
    ev1.write(2, 1, packAddress(7, 0), 0, 0.3);
    ev2.write(5, 2, packAddress(7, 0), 0, 0.9);

    const a = ev1.at(0);
    const b = ev1.at(1);

    // Release b while a stays active (LIFO); double-release must be a safe no-op
    b.release();
    b.release();

    const c = ev1.at(2);
    is(c, b);
    is(c.index, 2);
    equals(c.value, Math.fround(0.3));

    // Subclasses have separate pools
    const s = StartEvent.at(ev1, 0);
    is(s instanceof StartEvent, true);
    is(s === a, false);

    // Reset releases views and zeroes size
    const other = ev2.at(0);
    ev1.reset();
    is(ev1.size, 0);
    is(a.events, null);
    is(a.index, -1);
    is(c.events, null);
    is(s.events, null);
    is(other.events, null);
});
