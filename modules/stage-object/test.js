
import {
    assertEquals as equals,
    assertStrictEquals as is,
    assertThrows as throws
} from 'jsr:@std/assert@1';

import Stream       from 'fn/stream/stream.js';
import Sequence     from 'sequence/modules/sequence.js';
import Events         from '../events.js';
import NoteIdentifier from '../events/note-identifier.js';
import Sequencer    from '../sequencer.js';
import Distributor  from '../distributor.js';
import DefaultInput from '../object/default-input.js';
import FrameStream  from '../frame-stream.js';
import StageObject  from '../stage-object.js';
import AudioObject  from '../audio-object.js';
import { TOKEN }    from '../playable.js';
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

Deno.test('StageObject declares named and numeric IOs without fabricating undeclared ones', () => {
    const transport = mockTransport();

    // 1. Array of IO names
    const a = new StageObject(transport, undefined, ['default', 'chords', 'clock'], ['default', 'monitor']);
    equals(a.inputs,  ['default', 'chords', 'clock']);
    equals(a.outputs, ['default', 'monitor']);
    is(a.input(), a.input(0));
    is(a.input('default'), a.input(0));
    is(a.input('default') instanceof DefaultInput, true);
    is(a.input('chords') instanceof Stream, true);
    is(a.input('chords').object, a);
    is(a.input('chords').io, IO.chords);
    is(a.output('monitor') instanceof Stream, true);
    is(a.output('monitor').object, a);

    // Undeclared ports return null (never fabricate phantom streams)
    is(a.input('trigger'), null);
    is(a.output('chords'), null);

    // .inputs / .outputs getters do not leak into toJSON()
    const json = a.toJSON();
    is('inputs' in json, false);
    is('outputs' in json, false);
    is(json.type, 'stage-object');

    // 2. Object map with custom streams (plus legacy size/names ignored)
    const customIn = new Stream();
    const customCh = new Stream();
    const b = new StageObject(transport, undefined, { size: 2, names: ['x'], 0: customIn, chords: customCh }, { default: true });
    is(b.input(0), customIn);
    is(b.input('default'), customIn);
    is(b.input('chords'), customCh);
    is(b.output('default') instanceof Stream, true);

    // 3. Zero ports
    const c = new StageObject(transport, undefined, 0, 0);
    equals(c.inputs, []);
    equals(c.outputs, []);
    is(c.input(0), null);
    is(c.output(0), null);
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

Deno.test('AudioObject receives Event views on DefaultInput without needing an Events buffer', () => {
    const transport = mockTransport(2, 0);
    const events    = new Events();
    const log       = [];

    class TestAudio extends AudioObject {
        constructor(t, data) {
            super(t, data, 1, 0);
        }

        start(time, pitch, gain) {
            log.push([time, pitch, gain]);
        }
    }

    const obj = new TestAudio(transport, { gain: 0.75 });
    equals(obj.inputs, ['default']);
    equals(obj.outputs, []);
    is(obj.gain, 0.75);
    is(obj.input(0) instanceof DefaultInput, true);
    is(obj.input(0).object, obj);

    // Push a pooled Event view through DefaultInput
    const ev = events.at(events.writeStart(0.5, 1, 60, 0.5, 0, 1));
    obj.input(0).push(ev);
    ev.release();
    equals(log, [[0.5, 60, 0.5]]);
});

Deno.test('StageObject end-to-end with Sequencer, Distributor, and destroy() cache invalidation', () => {
    const transport = mockTransport(2, 0);
    const ids       = new NoteIdentifier();
    const events    = new Events();
    const log       = [];

    class TestSynth extends StageObject {
        constructor(t) {
            super(t, undefined, ['default', 'clock'], ['monitor']);
        }

        start(time, pitch, gain) {
            log.push(['start', time, pitch, gain]);
            return {
                stop(stopTime) {
                    log.push(['stop', stopTime, pitch]);
                }
            };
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

    // Destroy synth mid-note: stops active voices, marks ports 'done', clears maps
    const defaultInput = synth.input('default');
    synth.destroy();
    is(defaultInput.status, 'done');
    is(synth.input('default'), null);
    equals(log, [
        ['start', 0, 60, 0.5],
        ['stop',  0, 60]
    ]);

    // Next frame [1, 2): Distributor sees defaultInput.status === 'done' and drops E4 cleanly
    events.release();
    sequencer.push({ b1: 1, b2: 2 });
    is(log.length, 2);
});

Deno.test('StageObject.output("monitor") lazily taps DefaultInput for id-addressed, MIDI, and stolen-voice events', () => {
    const transport = mockTransport(2, 0);
    const events    = new Events();
    const seen      = [];

    // Mock instrument returning a voice with a mutable TOKEN to simulate stealing
    let lastVoice = null;
    class TestInst extends AudioObject {
        constructor(t) {
            super(t, undefined, 1, 0);
        }

        start() {
            lastVoice = { [TOKEN]: 1, stop() {} };
            return lastVoice;
        }

        stop() {}
    }

    const inst = new TestInst(transport);
    // Objects without input(0) return null for monitor
    const noIn = new StageObject(transport, undefined, 0, 0);
    is(noIn.output('monitor'), null);

    // Monitor stream is cached, tagged with IO.monitor, and reachable by name or number
    const mon = inst.output('monitor');
    is(mon instanceof Stream, true);
    is(inst.output(IO.monitor), mon);
    is(mon.object, inst);
    is(mon.io, IO.monitor);

    mon.each((ev) => seen.push([ev.type, ev[0], ev.number]));

    // 1) id-addressed start + stolen voice stop (TOKEN bumped before stop arrives)
    const s1 = events.at(events.writeStart(0.5, 1, 60, 0.8, 0, 3));
    inst.input(0).push(s1);
    s1.release();
    lastVoice[TOKEN] = 99;
    const e1 = events.at(events.writeStop(1.0, 1, 60, 0, 0, 3));
    inst.input(0).push(e1);
    e1.release();

    // 2) Anonymous MIDI noteon/noteoff (id === 0)
    const s2 = events.at(events.writeStart(1.2, 1, 64, 0.6, 0, 0));
    inst.input(0).push(s2);
    s2.release();
    const e2 = events.at(events.writeStop(1.5, 1, 64, 0, 0, 0));
    inst.input(0).push(e2);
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
