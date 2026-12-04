
import {
    assertAlmostEquals as approx,
    assertEquals as equals,
    assertStrictEquals as is,
    assertThrows as throws
} from 'jsr:@std/assert@1';

import Stream          from 'fn/stream/stream.js';
import Sequence        from 'sequence/modules/sequence.js';
import { packAddress } from 'sequence/modules/event/address.js';
import { CURVES }      from 'sequence/modules/event/curves.js';
import { PARAMS }      from 'sequence/modules/event/params.js';
import Events         from '../events.js';
import NoteIdentifier from '../events/note-identifier.js';
import Sequencer    from '../sequencer.js';
import Distributor  from '../distributor.js';
import FrameStream  from '../frame-stream.js';
import StageObject  from '../stage-object.js';
import AudioObject  from '../audio-object.js';
import {
    IO,
    IONAMES,
    registerInOut,
    toInOutNumber,
    toInOutName
} from '../io.js';


const mockTransport = (rate = 2, currentTime = 0) => ({
    context: { currentTime },
    timeAtBeat: (beat) => beat / rate,
    rateAtTime: () => rate
});


Deno.test('IO registry maps default, numbered channels, semantic names, and dynamic custom names', () => {
    is(toInOutNumber(), 0);
    is(toInOutNumber(0), 0);
    is(toInOutNumber('0'), 0);
    is(toInOutNumber('default'), 0);
    is(toInOutName(0), 'default');
    is(toInOutName('default'), 'default');

    is(toInOutNumber('1'), 1);
    is(toInOutNumber(16), 16);
    is(toInOutName(16), '16');

    is(toInOutNumber('chords'), IO.chords);
    is(toInOutName(IO.clock), 'clock');
    is(IONAMES[IO.trigger], 'trigger');

    // Dynamic registration in 128..255 (idempotent)
    const id = registerInOut('harmony-root');
    is(id >= 128 && id <= 255, true);
    is(registerInOut('harmony-root'), id);
    is(toInOutNumber('harmony-root'), id);
    is(toInOutName(id), 'harmony-root');

    // Invalid / unregistered errors
    throws(() => toInOutNumber(-1), RangeError);
    throws(() => toInOutNumber(256), RangeError);
    throws(() => toInOutNumber('nope-unregistered'), Error);
    throws(() => registerInOut(''), TypeError);
});

Deno.test('StageObject creates non-enumerable numbered outputs without fabricating extra ones', () => {
    const transport = mockTransport();

    // 1. Numeric output count creates non-enumerable indexed Streams
    const a = new StageObject(transport, undefined, 2);
    is(a instanceof Stream.Consumer, true);
    is(a[0] instanceof Stream, true);
    is(a[1] instanceof Stream, true);
    is(a[2], undefined);
    is(a[0].object, a);
    is(a[0].io, 0);
    is(a[1].io, 1);

    // Indexed outputs do not leak into toJSON()
    const json = a.toJSON();
    is('0' in json, false);
    is('1' in json, false);
    is(json.type, 'stage-object');

    // destroy() stops all numbered outputs
    a.destroy();
    is(a[0].status, 'done');
    is(a[1].status, 'done');

    // 2. Default (0 outputs) creates no numbered outputs
    const c = new StageObject(transport);
    is(c[0], undefined);
    c.destroy();
});

Deno.test('StageObject.assign merges nested objects and guards against null values', () => {
    const target = {
        nested: { a: 1, b: 2 },
        nullable: null,
        existing: { x: 10 },
        plain: 'before'
    };

    // Merge nested object, overwrite null target with object, and overwrite object with null
    StageObject.assign(target, {
        id: 99,
        type: 'ignored',
        style: 'ignored',
        nested: { b: 3, c: 4 },
        nullable: { k: 1 },
        existing: null,
        plain: 'after'
    });

    equals(target.nested, { a: 1, b: 3, c: 4 });
    equals(target.nullable, { k: 1 });
    is(target.existing, null);
    is(target.plain, 'after');
    is('id' in target, false);
    is('type' in target, false);
    is('style' in target, false);
});

Deno.test('AudioObject receives Event views directly via StageObject.push() without needing an Events buffer', () => {
    const transport = mockTransport(2, 0);
    const events    = new Events();
    const log       = [];

    class TestAudio extends AudioObject {
        constructor(t, data) {
            super(t, data, 0);
        }

        start(time, pitch, gain) {
            log.push([time, pitch, gain]);
        }
    }

    const obj = new TestAudio(transport, { gain: 0.75 });
    is(obj[0], undefined);
    is(obj.gain, 0.75);
    is(obj instanceof Stream.Consumer, true);

    // Push a pooled Event view directly onto AudioObject
    const ev = events.at(events.writeStart(0.5, 1, 60, 0.5, 0, 1));
    obj.push(ev);
    ev.release();
    equals(log, [[0.5, 60, 0.5]]);
});

Deno.test('StageObject end-to-end with Sequencer, Distributor, and destroy() cache invalidation', () => {
    const transport = mockTransport(2, 0);
    const ids       = new NoteIdentifier();
    const events    = new Events();
    const log       = [];

    class TestSynth extends StageObject {
        #voices = new Map();

        constructor(t) {
            super(t, undefined, 0);
        }

        start(time, pitch, gain, offset, id) {
            log.push(['start', time, pitch, gain]);
            this.#voices.set(id, pitch);
        }

        stop(stopTime, pitch, gain, id) {
            const p = id ? this.#voices.get(id) : pitch;
            if (p === undefined) return;
            log.push(['stop', stopTime, p]);
            if (id) this.#voices.delete(id);
        }

        [Stream.$stop](time = this.transport.context.currentTime) {
            for (const pitch of this.#voices.values()) {
                log.push(['stop', time, pitch]);
            }
            this.#voices.clear();
            return super[Stream.$stop]();
        }
    }

    const synth = new TestSynth(transport);
    synth.id    = 7;

    const seq = Sequence.from({
        events: [
            [0, 'note', 'C4', 0.5, 4],  // t=0..2s
            [1, 'note', 'E4', 0.5, 1]   // t=0.5..1s
        ]
    });

    const distributor = new Distributor([synth]);
    const sequencer   = new Sequencer(transport, ids, events, seq, 7);
    sequencer.pipe(distributor);
    sequencer.start(0);

    // Frame [0, 1): C4 starts at t=0
    events.release();
    sequencer.push({ b1: 0, b2: 1 });
    equals(log, [
        ['start', 0, 60, 0.5]
    ]);

    // Destroy synth mid-note: marks consumer 'done' and clears output maps
    synth.destroy();
    is(synth.status, 'done');
    equals(log, [
        ['start', 0, 60, 0.5],
        ['stop',  0, 60]
    ]);

    // Next frame [1, 2): Distributor sees synth evicted via done() and drops E4 cleanly
    events.release();
    sequencer.push({ b1: 1, b2: 2 });
    is(log.length, 2);
});

Deno.test('StageObject.monitor lazily taps pushed id-addressed and MIDI events and stops on destroy()', () => {
    const transport = mockTransport(2, 0);
    const events    = new Events();
    const seen      = [];

    class TestInst extends AudioObject {
        constructor(t) {
            super(t, undefined, 0);
        }

        start() {}
        stop() {}
    }

    const inst = new TestInst(transport);

    // Monitor stream is lazily created, cached, and tagged with object + 'monitor'
    const mon = inst.monitor;
    is(mon instanceof Stream, true);
    is(inst.monitor, mon);
    is(mon.object, inst);
    is(mon.io, 'monitor');

    mon.each((ev) => seen.push([ev.type, ev[0], ev.number]));

    // 1) id-addressed start and stop
    const s1 = events.at(events.writeStart(0.5, 1, 60, 0.8, 0, 3));
    inst.push(s1);
    s1.release();
    const e1 = events.at(events.writeStop(1.0, 1, 60, 0, 0, 3));
    inst.push(e1);
    e1.release();

    // 2) Anonymous MIDI noteon/noteoff (id === 0)
    const s2 = events.at(events.writeStart(1.2, 1, 64, 0.6, 0, 0));
    inst.push(s2);
    s2.release();
    const e2 = events.at(events.writeStop(1.5, 1, 64, 0, 0, 0));
    inst.push(e2);
    e2.release();

    equals(seen, [
        ['start', 0.5, 60],
        ['stop',  1.0, 60],
        ['start', 1.2, 64],
        ['stop',  1.5, 64]
    ]);

    inst.destroy();
    is(mon.status, 'done');
});

Deno.test('FrameStream buffers lookahead events, orders stop before start, cancels cued notes, and clamps stops', () => {
    const context = { currentTime: 0.0 };
    const events  = new Events();
    const frames  = new FrameStream(context);
    const out     = [];

    frames.each((ev) => out.push([ev.type, ev[0], ev.number]));

    // Schedule two notes ahead of currentTime: id=1 (0.10..0.30) and id=2 (0.20..0.50),
    // plus id=3 starting at exact same timestamp 0.30 as id=1's stop
    const push = (idx) => {
        const ev = events.at(idx);
        frames.push(ev);
        ev.release();
    };

    push(events.writeStart(0.10, 1, 60, 0.8, 0, 1));
    push(events.writeStop( 0.30, 1, 60, 0,   0, 1));
    push(events.writeStart(0.30, 1, 64, 0.7, 0, 3));
    push(events.writeStart(0.20, 1, 67, 0.6, 0, 2));
    push(events.writeStop( 0.50, 1, 67, 0,   0, 2));

    // At t=0.05 nothing is due yet
    frames.flush(0.05);
    equals(out, []);
    is(frames.pending, 5);

    // Mid-lookahead stop at t=0.15 cancels cued id=2 (startTime 0.20 >= 0.15) silently
    // and clamps in-flight id=1's stop from 0.30 -> 0.25
    push(events.writeStop(0.15, 1, 67, 0, 0, 2));
    push(events.writeStop(0.25, 1, 60, 0, 0, 1));
    is(frames.pending, 3);

    // Flush at t=0.10 -> id=1 starts
    frames.flush(0.10);
    equals(out, [['start', 0.10, 60]]);

    // Flush at t=0.30 -> id=1 stops at 0.25, id=3 starts at 0.30 (id=2 never appears)
    frames.flush(0.30);
    equals(out, [
        ['start', 0.10, 60],
        ['stop',  0.25, 60],
        ['start', 0.30, 64]
    ]);
    is(frames.pending, 0);

    // Same-timestamp ordering: stop sorts before start even when pushed after start
    push(events.writeStart(1.0, 1, 72, 0.5, 0, 4));
    push(events.writeStop( 1.0, 1, 64, 0,   0, 3));
    frames.flush(1.0);
    equals(out.slice(-2), [
        ['stop',  1.0, 64],
        ['start', 1.0, 72]
    ]);

    // stop() clears queued events and marks stream done
    push(events.writeStop(2.0, 1, 72, 0, 0, 4));
    is(frames.pending, 1);
    frames.stop();
    is(frames.pending, 0);
    is(frames.status, 'done');
});

function mockAudioParam() {
    const calls = [];
    return {
        calls,
        setValueAtTime(v, t)               { calls.push(['set', v, t]); },
        linearRampToValueAtTime(v, t)      { calls.push(['linear', v, t]); },
        exponentialRampToValueAtTime(v, t) { calls.push(['exponential', v, t]); },
        setTargetAtTime(v, t, d)           { calls.push(['target', v, t, d]); },
        setValueCurveAtTime(v, t, d)       { calls.push(['curve', v, t, d]); },
        cancelAndHoldAtTime(t)             { calls.push(['hold', t]); },
        cancelScheduledValues(t)           { calls.push(['cancel', t]); }
    };
}

class MockPushSynth extends StageObject {
    constructor(transport) {
        super(transport, undefined, 0);
        this.log  = [];
        this.gain = mockAudioParam();
        this.pan  = 0;
    }

    start(time, pitch, gain, offset, id) {
        this.log.push(offset ?
            ['start', time, pitch, gain, offset, id] :
            ['start', time, pitch, gain, id]
        );
    }

    stop(time, pitch, gain, id) {
        this.log.push(['stop', time, pitch, gain, id]);
    }
}

function pushEvent(target, events, idx) {
    const ev = events.at(idx);
    target.push(ev);
    ev.release();
}

Deno.test('Frames -> Sequencer (beat->time) -> Distributor -> StageObject.push() dispatches notes with ids and AudioParam control', () => {
    const ids       = new NoteIdentifier();
    const events    = new Events();
    const transport = mockTransport(2, 0); // 120 BPM: 2 beats/sec -> time = beat / 2
    const frames    = new Stream();
    const synth     = new MockPushSynth(transport);
    synth.id        = 4;

    // StageObject exposes transport.context directly as .context
    is(synth.context, transport.context);

    const seq = Sequence.from({
        events: [
            [0,   'note',    'C4', 0.5,  2.0],        // id 1: beat 0..2 -> t=0.0..1.0s
            [0.5, 'note',    'C4', 0.25, 0.5],        // id 2: beat 0.5..1 -> t=0.25..0.5s
            [1,   'control', 'gain.target', 0.5, 0.4] // beat 1, dur 0.4 beats -> t=0.5s, dur=0.2s
        ]
    });

    const distributor = new Distributor([synth]);
    const sequencer   = new Sequencer(transport, ids, events, seq, 4);
    frames.pipe(sequencer).pipe(distributor);
    sequencer.start(0);

    for (let b = 0; b < 3; b++) {
        events.release();
        Stream.push(frames, { b1: b, b2: b + 1 });
    }

    equals(synth.log, [
        ['start', 0,    60, 0.5,  1],
        ['start', 0.25, 60, 0.25, 2],
        ['stop',  0.5,  60, 0.25, 2],
        ['stop',  1.0,  60, 0.5,  1]
    ]);
    is(synth.gain.calls.length, 1);
    is(synth.gain.calls[0][0], 'target');
    is(synth.gain.calls[0][1], 0.5);
    is(synth.gain.calls[0][2], 0.5);
    approx(synth.gain.calls[0][3], 0.2, 1e-6);

    synth.destroy();
    frames.stop();
});

Deno.test('StageObject.push() forwards addressed note ids and anonymous MIDI id === 0 to start() and stop()', () => {
    const events = new Events();
    const synth  = new MockPushSynth(mockTransport(2, 0));

    // Addressed note events (id > 0)
    pushEvent(synth, events, events.writeStart(1, 1, 60, 0.5, 0, 7));
    pushEvent(synth, events, events.writeStop( 3, 1, 60, 0,   0, 7));

    // Anonymous live MIDI noteon/noteoff (id === 0)
    pushEvent(synth, events, events.writeStart(4, 1, 67, 0.75, 0, 0));
    pushEvent(synth, events, events.writeStop( 5, 1, 67, 0,    0, 0));

    equals(synth.log, [
        ['start', 1, 60, 0.5,  7],
        ['stop',  3, 60, 0,    7],
        ['start', 4, 67, 0.75, 0],
        ['stop',  5, 67, 0,    0]
    ]);

    synth.destroy();
});

Deno.test('Sequencer -> StageObject.push() converts past and negative chased onsets to (currentTime, offset)', () => {
    const ids       = new NoteIdentifier();
    const events    = new Events();
    const transport = mockTransport(2, 5.0); // 2 beats/s, currentTime = 5.0s (beat 10)
    const synth     = new MockPushSynth(transport);

    const seq = Sequence.from({
        events: [
            [0, 'note', 'C4', 0.5, 16] // cold start at beat 10, seq beat 4 -> onset at beat 6 (3.0s)
        ]
    });

    const sequencer = new Sequencer(transport, ids, events, seq, 1);
    sequencer.pipe(synth);
    sequencer.start(10, 4);

    events.release();
    sequencer.push({ b1: 10, b2: 11 });

    // Direct negative time (-2.0s) when currentTime = 5.0s -> clamped to 5.0s with offset = 7.0s
    pushEvent(synth, events, events.writeStart(-2.0, 1, 48, 0.5, 0, 99));

    equals(synth.log, [
        ['start', 5.0, 60, 0.5, 2.0, 1],
        ['start', 5.0, 48, 0.5, 7.0, 99]
    ]);

    synth.destroy();
    sequencer.stop();
});

Deno.test('StageObject.push() dispatches control events (AudioParam + plain property) and ignores chord events', () => {
    const events = new Events();
    const synth  = new MockPushSynth(mockTransport(2, 0));

    // AudioParam curves on synth.gain (times and durations already in seconds)
    pushEvent(synth, events, events.writeControl(0, 1, packAddress(PARAMS.gain, CURVES.set),    0.25, 0));
    pushEvent(synth, events, events.writeControl(1, 1, packAddress(PARAMS.gain, CURVES.linear), 0.75, 0));
    pushEvent(synth, events, events.writeControl(2, 1, packAddress(PARAMS.gain, CURVES.target), 0.5,  0.2));
    pushEvent(synth, events, events.writeControl(3, 1, packAddress(PARAMS.gain, CURVES.hold),   0,    0));
    pushEvent(synth, events, events.writeControl(4, 1, packAddress(PARAMS.gain, CURVES.cancel), 0,    0));

    // Plain property on synth.pan (only set applies)
    pushEvent(synth, events, events.writeControl(0.5, 1, packAddress(PARAMS.pan, CURVES.set),    -0.5, 0));
    pushEvent(synth, events, events.writeControl(1.0, 1, packAddress(PARAMS.pan, CURVES.linear),  0.9, 0));

    // Chord event is currently a safe no-op
    pushEvent(synth, events, events.writeChord(2, 1, 0, 2183170082, 1));

    equals(synth.gain.calls.length, 5);
    equals(synth.gain.calls[0], ['set',    0.25, 0]);
    equals(synth.gain.calls[1], ['linear', 0.75, 1]);
    is(synth.gain.calls[2][0], 'target');
    is(synth.gain.calls[2][1], 0.5);
    is(synth.gain.calls[2][2], 2);
    approx(synth.gain.calls[2][3], 0.2, 1e-6);
    equals(synth.gain.calls[3], ['hold',   3]);
    equals(synth.gain.calls[4], ['cancel', 4]);

    is(synth.pan, -0.5);
    equals(synth.log, []);

    synth.destroy();
});
