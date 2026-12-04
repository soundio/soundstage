
import {
    assertEquals as equals,
    assertStrictEquals as is,
    assertAlmostEquals as approx
} from 'jsr:@std/assert@1';

import Stream       from 'fn/stream/stream.js';
import { CURVES }   from 'sequence/modules/event/curves.js';
import { PARAMS }   from 'sequence/modules/event/params.js';
import { unpackParam, unpackCurve } from 'sequence/modules/event/address.js';
import StageObject from '../../modules/stage-object.js';
import MIDIIn      from '../midi-in.js';


// Minimal mock MIDIInput port implementing EventTarget semantics
function mockMIDIPort(id, name = id) {
    const listeners = { midimessage: new Set(), statechange: new Set() };
    return {
        id,
        name,
        type:  'input',
        state: 'connected',
        listeners,
        addEventListener(type, fn)    { listeners[type]?.add(fn); },
        removeEventListener(type, fn) { listeners[type]?.delete(fn); },
        emit(data, timeStamp) {
            const event = { data: Uint8Array.from(data), timeStamp, target: this };
            for (const fn of listeners.midimessage) fn(event);
        },
        disconnect() {
            this.state = 'disconnected';
            const event = { port: this, target: this };
            for (const fn of Array.from(listeners.statechange)) fn(event);
        }
    };
}

function mockTransport(currentTime = 1.0) {
    return {
        context: {
            sampleRate:    48000,
            baseLatency:   256 / 48000,
            outputLatency: 512 / 48000,
            currentTime,
            getOutputTimestamp: () => ({ contextTime: currentTime - 0.016, performanceTime: 1000 })
        }
    };
}


Deno.test('MIDIIn exposes omni output [0] and channel outputs [1..16]', () => {
    const midiIn = new MIDIIn(mockTransport());

    is(midiIn[0] instanceof Stream, true);
    is(midiIn[1] instanceof Stream, true);
    is(midiIn[16] instanceof Stream, true);
    is(midiIn[17], undefined);
    is(midiIn[1].object, midiIn);
    is(midiIn[1].io, 1);
    is('0' in midiIn.toJSON(), false);

    midiIn.destroy();
});

Deno.test('MIDIIn translates noteon, noteoff, CC, and pitch bend onto omni and channel outputs', () => {
    const midiIn = new MIDIIn(mockTransport(2.0), { pitchBendRange: 2 });
    const omni   = [];
    const ch1    = [];
    const ch2    = [];

    // Copy event fields synchronously before Event view is released
    const capture = (arr) => (ev) => arr.push(
        ev.type === 'control' ?
            [ev.type, ev[0], unpackParam(ev[2]), unpackCurve(ev[2]), ev[3], ev[4]] :
            [ev.type, ev[0], ev[2], ev[3]]
    );

    midiIn[0].each(capture(omni));
    midiIn[1].each(capture(ch1));
    midiIn[2].each(capture(ch2));

    // Note On ch 1 (0x90), C4 (60), vel 127
    midiIn.receive([0x90, 60, 127], 2.0);
    // Note On vel 0 ch 1 -> normalised to Stop
    midiIn.receive([0x90, 60, 0], 2.25);
    // Note Off ch 2 (0x81), E4 (64), vel 64
    midiIn.receive([0x81, 64, 64], 2.5);
    // CC 1 (modulation) ch 1 -> 0..1
    midiIn.receive([0xB0, 1, 127], 2.6);
    // CC 10 (pan) ch 1 -> signed -1..1 (64 -> 0, 0 -> -1, 127 -> 1)
    midiIn.receive([0xB0, 10, 64], 2.7);
    midiIn.receive([0xB0, 10, 0], 2.75);
    // Pitch Bend ch 1: centre (0, 64 -> 0), max up (127, 127 -> +2 semitones), max down (0, 0 -> -2)
    midiIn.receive([0xE0, 0, 64], 2.8);
    midiIn.receive([0xE0, 127, 127], 2.85);
    midiIn.receive([0xE0, 0, 0], 2.9);
    // Ignored: MIDI Clock (0xF8), Active Sensing (0xFE), CC 0, Program Change (0xC0)
    midiIn.receive([0xF8], 3.0);
    midiIn.receive([0xFE], 3.0);
    midiIn.receive([0xB0, 0, 10], 3.0);
    midiIn.receive([0xC0, 5], 3.0);

    is(omni.length, 9);
    is(ch1.length, 8);
    is(ch2.length, 1);

    // Verify note start/stop decoding
    equals(ch1[0], ['start', 2.0,  60, 1]);
    equals(ch1[1], ['stop',  2.25, 60, 0]);
    is(ch2[0][0], 'stop');
    is(ch2[0][1], 2.5);
    is(ch2[0][2], 64);
    approx(ch2[0][3], 64 / 127, 1e-6);

    // Verify CC modulation and centred pan
    equals(ch1[2], ['control', 2.6,  PARAMS.modulation, CURVES.set, 1,  0]);
    equals(ch1[3], ['control', 2.7,  PARAMS.pan,        CURVES.set, 0,  0]);
    equals(ch1[4], ['control', 2.75, PARAMS.pan,        CURVES.set, -1, 0]);

    // Verify pitch bend scaled to ±pitchBendRange semitones
    equals(ch1[5], ['control', 2.8,  PARAMS.pitch, CURVES.set, 0,  0]);
    equals(ch1[6], ['control', 2.85, PARAMS.pitch, CURVES.set, 2,  0]);
    equals(ch1[7], ['control', 2.9,  PARAMS.pitch, CURVES.set, -2, 0]);

    midiIn.destroy();
});

Deno.test('MIDIIn filters ports, attaches asynchronously, dejitters DOM timestamps, and serialises .port', () => {
    const transport = mockTransport(5.0);
    // Selecting a port id before any ports exist must not throw
    const midiIn = new MIDIIn(transport, { port: 'kbd-2' });
    const seen   = [];

    midiIn[0].each((ev) => seen.push([ev.type, ev[0], ev[2]]));

    const p1 = mockMIDIPort('kbd-1');
    const p2 = mockMIDIPort('kbd-2');
    midiIn.addPort(p1);
    midiIn.addPort(p2);

    // Only kbd-2 is attached while .port === 'kbd-2'
    is(p1.listeners.midimessage.size, 0);
    is(p2.listeners.midimessage.size, 1);

    // Two notes 1.25ms apart preserve exact sub-quantum spacing via contextTimeAtTime()
    const expectedDelay = 7 * (128 / 48000);
    p1.emit([0x90, 60, 100], 1000);
    p2.emit([0x90, 64, 100], 1000);
    p2.emit([0x90, 67, 100], 1001.25);
    is(seen.length, 2);
    is(seen[0][0], 'start');
    is(seen[0][2], 64);
    approx(seen[0][1], (5.0 - 0.016) + expectedDelay, 1e-9);
    is(seen[1][2], 67);
    approx(seen[1][1] - seen[0][1], 0.00125, 1e-9);

    // Switching .port to undefined enters omni port mode without breaking existing pipes
    midiIn.port = undefined;
    is(p1.listeners.midimessage.size, 1);
    is(p2.listeners.midimessage.size, 1);
    p1.emit([0x90, 60, 100], 1000);
    is(seen.length, 3);

    // Disconnecting a port removes its listeners and deletes it from .ports
    p2.disconnect();
    is(p2.listeners.midimessage.size, 0);
    is('kbd-2' in midiIn.ports, false);

    // toJSON() preserves port id when set
    midiIn.port = 'kbd-1';
    const json  = midiIn.toJSON();
    is(json.type, 'midi-in');
    is(json.port, 'kbd-1');
    is(json.pitchBendRange, 2);

    // destroy() detaches remaining listeners and stops outputs
    const out0 = midiIn[0];
    midiIn.destroy();
    is(p1.listeners.midimessage.size, 0);
    is(out0.status, 'done');
});

Deno.test('MIDIIn -> StageObject dispatches live MIDI notes (id === 0) and pitch bend', () => {
    const transport  = mockTransport(1.0);
    const midiIn     = new MIDIIn(transport);
    const log        = [];
    const pitchCalls = [];

    // Minimal StageObject target with AudioParam-like pitch + start/stop
    class TestInstrument extends StageObject {
        constructor(t) {
            super(t, undefined, 0);
            this.pitch = {
                setValueAtTime(v, t) { pitchCalls.push([v, t]); },
                linearRampToValueAtTime() {},
                exponentialRampToValueAtTime() {},
                setTargetAtTime() {},
                setValueCurveAtTime() {},
                cancelAndHoldAtTime() {},
                cancelScheduledValues() {}
            };
        }

        start(time, pitch, gain, offset, id) {
            log.push(['start', time, pitch, gain, id]);
        }

        stop(time, pitch, gain, id) {
            log.push(['stop', time, pitch, gain, id]);
        }
    }

    const target = new TestInstrument(transport);
    midiIn[1].pipe(target);

    midiIn.receive([0x90, 60, 127], 1.0);
    midiIn.receive([0xE0, 127, 127], 1.1);
    midiIn.receive([0x80, 60, 0], 1.2);

    equals(log, [
        ['start', 1.0, 60, 1, 0],
        ['stop',  1.2, 60, 0, 0]
    ]);
    equals(pitchCalls, [[2, 1.1]]);

    midiIn.destroy();
    target.destroy();
});
