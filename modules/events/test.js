
import {
    assertEquals as equals,
    assertStrictEquals as is,
    assertThrows as throws
} from 'jsr:@std/assert@1';

import { TYPES }       from 'sequence/modules/event/types.js';
import { packAddress } from 'sequence/modules/event/address.js';
import Events          from '../events.js';
import NoteIdentifier  from './note-identifier.js';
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

    const b   = new Events(4, 16);
    is(b.bufferSize, 4);
    is(b.buffer.byteLength, 4 * Event.BYTES);
    is(b.buffer.maxByteLength, 16 * Event.BYTES);
});

Deno.test('Events.writeControl() resizes buffer and throws when full', () => {
    const events = new Events(4, 16);

    for (let i = 0; i < 16; i++) {
        const idx = events.writeControl(i * 0.25, 1, packAddress(7, 1), i / 16, 0.1);
        is(idx, i);
    }

    is(events.size, 16);
    is(events.bufferSize, 16);
    is(events.buffer.byteLength, 16 * Event.BYTES);

    throws(
        () => events.writeControl(99, 1, packAddress(7, 1), 1, 0),
        RangeError
    );
});

Deno.test('Events.at() bounds and unsupported address errors', () => {
    const events = new Events(4, 16);
    events.writeControl(0, 0, 0, 0, 0);

    throws(() => events.at(-1), RangeError);
    throws(() => events.at(1),  RangeError);
    throws(() => events.at(0),  Error);
});

Deno.test('Events.at() ControlEvent read and write-through', () => {
    const events = new Events(4, 16);
    events.writeControl(1.5, 2, packAddress(7, 1), 0.5, 0.25);

    const control = events.at(0);
    is(control instanceof ControlEvent, true);
    is(control[0], 1.5);
    is(control[1], TYPES.control);
    is(control[2], packAddress(7, 1));
    is(control[3], 0.5);
    is(control[4], 0.25);
    is(control.type, 'control');
    is(control.beat, 1.5);
    is(control.target, 2);
    is(control.address, 'gain.linear');
    is(control.name, 'gain');
    is(control.curve, 'linear');
    is(control.value, 0.5);
    // Interpreted .duration is 0 for linear ramps while [4] holds the raw slot
    is(control.duration, 0);
    equals([...control], [1.5, TYPES.control, packAddress(7, 1), 0.5, 0.25]);
    equals(control.toJSON(), [1.5, TYPES.control, packAddress(7, 1), 0.5, 0.25]);

    // Mutate through view (both numeric and string accessors) and confirm buffer updates
    control[0]       = 3.25;
    control.target   = 9;
    control.address  = 'frequency.exponential';
    control[3]       = 880;
    control[4]       = 0.75;
    control.release();

    const again = events.at(0);
    is(again, control);
    is(again.beat, 3.25);
    is(again.target, 9);
    is(again[2], packAddress(74, 2));
    is(again.address, 'frequency.exponential');
    is(again.name, 'frequency');
    is(again.curve, 'exponential');
    is(again.value, 880);
    is(again[4], 0.75);

    // Set by string name and by numeric id; .duration reflects [4] on target curves
    again.name  = 'cutoff';
    again.curve = 'target';
    is(again.name, 'cutoff');
    is(again.curve, 'target');
    is(again.address, 'cutoff.target');
    is(again[2], packAddress(160, 3));
    is(again.duration, 0.75);
    is(again.toString(), '3.2500 control cutoff.target 880 0.75');

    again.name  = 10;
    again.curve = 5;
    is(again.name, 'pan');
    is(again.curve, 'hold');
    is(again.address, 'pan.hold');
    is(again.toString(), '3.2500 control pan.hold');

    // Boundary and out-of-range guards
    again.name  = 1;
    again.name  = 4079;
    again.curve = 0;
    again.curve = 6;
    throws(() => { again.name = 'notAParam'; }, Error);
    throws(() => { again.curve = 'notACurve'; }, Error);
    throws(() => { again.name = 0; }, RangeError);
    throws(() => { again.name = 4080; }, RangeError);
    throws(() => { again.name = -1; }, RangeError);
    throws(() => { again.name = NaN; }, RangeError);
    throws(() => { again.curve = -1; }, RangeError);
    throws(() => { again.curve = 7; }, RangeError);
    throws(() => { again.curve = 16; }, RangeError);
    throws(() => { again[2] = 9; }, RangeError);
    throws(() => { again.address = 9; }, RangeError);
    again[2] = 0xFF00;
    is(again[2], 0xFF00);
    is(again[1], TYPES.control);
    is(again.type, 'control');

    again.release();
});

Deno.test('Events.at() StartEvent, StopEvent, ChordEvent dispatch', () => {
    const events = new Events(4, 16);
    events.writeStart(1.0, 3, 60, 0.5, 0, 42);
    events.writeStop(2.0,  3, 60, 0,   0, 42);
    events.writeChord(4.0, 1, 0, 2183170082, 2);

    const start = events.at(0);
    is(start instanceof StartEvent, true);
    is(start[0], 1.0);
    is(start[1], TYPES.start);
    is(start[2], 60);
    is(start[3], 0.5);
    is(start.type, 'start');
    is(start.beat, 1.0);
    is(start.target, 3);
    is(start.number, 60);
    is(start.gain, '-6.0206dB');
    // Note id is internal to buffer, not exposed on StartEvent
    is('id' in start, false);
    is(start.events.u8[Event.BYTES * start.index + 23], 42);
    start[4] = 0x1234;
    is(start[4], 0x1234);
    is(start.attrs, 0x1234);
    is(start.pitch, 'C4');
    start.pitch = 'D4';
    is(start[2], 62);
    is(start.number, 62);
    start.gain = '0dB';
    is(start[3], 1);
    is(start.gain, '0dB');
    equals(start.toJSON(), [1.0, TYPES.start, 62, 1, 0x1234]);
    equals([...start], [1.0, TYPES.start, 62, 1, 0x1234]);
    is(start.toString(), '1.0000 start  D4 0dB');

    const stop = events.at(1);
    is(stop instanceof StopEvent, true);
    is(stop[1], TYPES.stop);
    is(stop.type, 'stop');
    is(stop[0], 2.0);
    is(stop[2], 60);
    is(stop[3], 0);
    is('id' in stop, false);
    equals(stop.toJSON(), [2.0, TYPES.stop, 60, 0, 0]);
    is(stop.toString(), '2.0000 stop   C4 -InfinitydB');

    const chord = events.at(2);
    is(chord instanceof ChordEvent, true);
    is(chord[0], 4.0);
    is(chord[1], TYPES.chord);
    is(chord[2], 0);
    is(chord[3], 2183170082);
    is(chord[4], 2);
    is(chord.type, 'chord');
    is(chord.beat, 4.0);
    is(chord.root, 'C');
    is(chord.extension, '');
    is('hsid' in chord, false);
    is(chord.duration, 2);
    is(chord.spell(), 'C');
    equals(chord.toJSON(), [4.0, TYPES.chord, 0, 2183170082, 2]);
    is(chord.toString(), '4.0000 chord C 2');
    chord.root      = 'E♭';
    chord.extension = '-7';
    is(chord[2], 3);
    is(chord.extension, '-7');
    chord.transpose(2);
    is(chord[2], 5);

    events.release();
});

Deno.test('Event pool LIFO recycling, double-release, and isolation', () => {
    const ev1 = new Events(4, 16);
    const ev2 = new Events(4, 16);

    ev1.writeControl(0, 1, packAddress(7, 0), 0.1);
    ev1.writeControl(1, 1, packAddress(7, 0), 0.2);
    ev1.writeControl(2, 1, packAddress(7, 0), 0.3);
    ev2.writeControl(5, 2, packAddress(7, 0), 0.9);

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
    ev1.release();
    is(ev1.size, 0);
    is(a.events, null);
    is(a.index, -1);
    is(c.events, null);
    is(s.events, null);
    is(other.events, null);
});

Deno.test('Events.copy() appends with resize, overwrites in place, and guards bounds', () => {
    const events = new Events(2, 8);
    events.writeStart(1.0, 1, 60, 0.5, 0x1234, 7);
    events.writeStart(2.0, 2, 64, 0.75, 0x5678, 8);

    // Default targetIndex appends and grows buffer past initial bufferSize (2 -> 4)
    const appended = events.copy(0);
    is(appended, 2);
    is(events.size, 3);
    is(events.bufferSize, 4);

    const view = events.at(2);
    is(view[0], 1.0);
    is(view.target, 1);
    is(view[2], 60);
    is(view[3], 0.5);
    is(view[4], 0x1234);
    is(view.events.u8[Event.BYTES * view.index + 23], 7);
    view.release();

    // Explicit targetIndex overwrites in place (compaction pattern)
    is(events.copy(1, 0), 0);
    is(events.size, 3);
    is(events.beatAt(0), 2.0);
    is(events.targetAt(0), 2);

    // Self-copy is a safe no-op
    is(events.copy(1, 1), 1);

    // Out-of-bounds source or target throws RangeError
    throws(() => events.copy(-1), RangeError);
    throws(() => events.copy(3),  RangeError);
    throws(() => events.copy(0, -1), RangeError);
    throws(() => events.copy(0, 4),  RangeError);
});

Deno.test('Events.copyFrom() copies across buffers with resize, overwrite, and bounds checks', () => {
    const src = new Events(2, 8);
    const dst = new Events(1, 4);
    src.writeStop(2.5, 4, 67, 0.25, 0xABCD, 19);
    src.writeStart(3.5, 5, 72, 0.8, 0x0001, 20);

    // Append slot 0 into dst
    is(dst.copyFrom(src, 0), 0);
    is(dst.size, 1);

    // Append slot 1 into dst (forces dst resize 1 -> 2)
    is(dst.copyFrom(src, 1), 1);
    is(dst.size, 2);
    is(dst.bufferSize, 2);

    const view = dst.at(0);
    is(view instanceof StopEvent, true);
    is(view[0], 2.5);
    is(view.target, 4);
    is(view[2], 67);
    is(view[3], 0.25);
    is(view[4], 0xABCD);
    is(view.events.u8[Event.BYTES * view.index + 23], 19);
    view.release();

    // Overwrite existing slot in dst
    is(dst.copyFrom(src, 1, 0), 0);
    is(dst.beatAt(0), 3.5);
    is(dst.targetAt(0), 5);

    // Out-of-bounds source or target throws RangeError
    throws(() => dst.copyFrom(src, -1), RangeError);
    throws(() => dst.copyFrom(src, 2),  RangeError);
    throws(() => dst.copyFrom(src, 0, -1), RangeError);
    throws(() => dst.copyFrom(src, 0, 3),  RangeError);
});

Deno.test('NoteIdentifier occupancy bitmap skips held voices across wrap and frees on deleteId()', () => {
    const ids = new NoteIdentifier();

    // Hold a long drone on target 7 (id = 1) and another on id = 3
    const drone1 = ids.createId(7);
    is(drone1, 1);

    const short2 = ids.createId(7);
    is(short2, 2);
    ids.deleteId(7, short2);

    const drone3 = ids.createId(7);
    is(drone3, 3);

    // Cycle 252 more short notes (ids 4..255), minting and deleting each
    for (let n = 4; n <= 255; n++) {
        const id = ids.createId(7);
        is(id, n);
        ids.deleteId(7, id);
    }

    // Wrap around: id 1 is STILL held by drone1, so createId must skip 1 and return 2!
    const afterWrap1 = ids.createId(7);
    is(afterWrap1, 2);

    // Next call: id 3 is STILL held by drone3, so createId must skip 3 and return 4!
    const afterWrap2 = ids.createId(7);
    is(afterWrap2, 4);

    // Delete drone1 -> frees bit 1; cycle all the way around and confirm id 1 is reusable again
    ids.deleteId(7, drone1);
    ids.deleteId(7, afterWrap1);
    ids.deleteId(7, afterWrap2);
    for (let n = 5; n <= 255; n++) {
        ids.deleteId(7, ids.createId(7));
    }
    is(ids.createId(7), 1);

    // Sparse high u16 target (65000) works without allocating a 64KB array
    is(ids.createId(65000), 1);
    is(ids.createId(65000), 2);
});
