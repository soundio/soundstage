
import {
    assertEquals as equals,
    assertStrictEquals as is,
    assertAlmostEquals as approx
} from 'jsr:@std/assert@1';

import Stream          from 'fn/stream/stream.js';
import Sequence        from 'sequence/modules/sequence.js';
import { packAddress } from 'sequence/modules/event/address.js';
import { CURVES }      from 'sequence/modules/event/curves.js';
import { PARAMS }      from 'sequence/modules/event/params.js';
import Events          from '../events.js';
import NoteIdentifier  from '../events/note-identifier.js';
import Sequencer       from '../sequencer.js';
import Distributor     from '../distributor.js';
import DefaultInput    from './default-input.js';


function mockTransport(rate = 2, currentTime = 0) {
    return {
        context: { currentTime },
        timeAtBeat(beat) { return beat / rate; },
        rateAtTime()     { return rate; }
    };
}

function mockFrames(transport) {
    const frames = new Stream();
    frames.transport  = transport;
    frames.timeAtBeat = (beat) => transport.timeAtBeat(beat);
    frames.emit       = (frame) => Stream.push(frames, frame);
    return frames;
}

function mockAudioParam() {
    const calls = [];
    return {
        calls,
        setValueAtTime(v, t)              { calls.push(['set', v, t]); },
        linearRampToValueAtTime(v, t)     { calls.push(['linear', v, t]); },
        exponentialRampToValueAtTime(v, t){ calls.push(['exponential', v, t]); },
        setTargetAtTime(v, t, d)          { calls.push(['target', v, t, d]); },
        setValueCurveAtTime(v, t, d)      { calls.push(['curve', v, t, d]); },
        cancelAndHoldAtTime(t)            { calls.push(['hold', t]); },
        cancelScheduledValues(t)          { calls.push(['cancel', t]); }
    };
}

function mockInstrument(context = { currentTime: 0 }) {
    const log = [];
    let nextVoiceNum = 0;

    return {
        context,
        log,
        gain: mockAudioParam(),
        pan:  0,
        start(time, pitch, gain, offset) {
            const voiceId = ++nextVoiceNum;
            log.push(offset ?
                ['start', voiceId, time, pitch, gain, offset] :
                ['start', voiceId, time, pitch, gain]
            );
            return {
                releaseTime: undefined,
                stop(stopTime) {
                    // Match Monophonic voice contract: ignore stops at or after current releaseTime
                    if (this.releaseTime !== undefined && stopTime >= this.releaseTime) return;
                    this.releaseTime = stopTime;
                    log.push(['voice.stop', voiceId, stopTime]);
                }
            };
        },
        stop(time, pitch, gain) {
            log.push(['target.stop', time, pitch, gain]);
        },
        chord(time, pitch, hsid, duration) {
            log.push(['chord', time, pitch, hsid, duration]);
        }
    };
}


function send(input, events, idx) {
    const ev = events.at(idx);
    input.push(ev);
    ev.release();
}


Deno.test('Frames -> Sequencer (beat->time) -> Distributor -> DefaultInput (#voices[id])', () => {
    const ids       = new NoteIdentifier();
    const events    = new Events();
    const transport = mockTransport(2, 0); // 120 BPM: 2 beats/sec -> time = beat / 2
    const frames    = mockFrames(transport);
    const synth     = mockInstrument(transport.context);
    synth.id        = 4;
    const input     = new DefaultInput(transport.context, synth);
    synth.input     = () => input;

    const seq = Sequence.from({
        events: [
            [0,   'note',    'C4', 0.5, 2.0],         // voice 1: beat 0..2 -> t=0.0..1.0s
            [0.5, 'note',    'C4', 0.25, 0.5],        // voice 2: beat 0.5..1 -> t=0.25..0.5s
            [1,   'control', 'gain.target', 0.5, 0.4] // beat 1, dur 0.4 beats -> t=0.5s, dur=0.2s
        ]
    });

    const distributor = new Distributor([synth]);
    const sequencer   = new Sequencer(transport, ids, events, seq, 4);
    frames.pipe(sequencer).pipe(distributor);
    sequencer.start(0);

    for (let b = 0; b < 3; b++) {
        events.release();
        frames.emit({ b1: b, b2: b + 1 });
    }

    equals(synth.log, [
        ['start',      1, 0,    60, 0.5],
        ['start',      2, 0.25, 60, 0.25],
        ['voice.stop', 2, 0.5],
        ['voice.stop', 1, 1.0]
    ]);
    is(synth.gain.calls.length, 1);
    is(synth.gain.calls[0][0], 'target');
    is(synth.gain.calls[0][1], 0.5);
    is(synth.gain.calls[0][2], 0.5);
    approx(synth.gain.calls[0][3], 0.2, 1e-6);
});

Deno.test('DefaultInput voice-stealing guard and id === 0 pitch fallback (no Transport needed)', () => {
    const events = new Events();
    const synth  = mockInstrument({ currentTime: 0 });
    const input  = new DefaultInput(synth.context, synth);

    // Start two voices with the SAME id = 7 -> first voice cleanly stolen before second starts
    send(input, events, events.writeStart(1, 1, 60, 0.5, 0, 7));
    send(input, events, events.writeStart(2, 1, 64, 0.5, 0, 7));

    // Stop id = 7 -> stops voice 2
    send(input, events, events.writeStop(3, 1, 64, 0, 0, 7));

    // Anonymous MIDI noteon/noteoff (id = 0, already in seconds) -> falls back to target.stop()
    send(input, events, events.writeStart(4, 1, 67, 0.75, 0, 0));
    send(input, events, events.writeStop(5, 1, 67, 0, 0, 0));

    equals(synth.log, [
        ['start',       1, 1, 60, 0.5],
        ['voice.stop',  1, 2],
        ['start',       2, 2, 64, 0.5],
        ['voice.stop',  2, 3],
        ['start',       3, 4, 67, 0.75],
        ['target.stop', 5, 67, 0]
    ]);
});

Deno.test('Sequencer -> DefaultInput converts past/negative chased onsets to (currentTime, offset)', () => {
    const ids       = new NoteIdentifier();
    const events    = new Events();
    const transport = mockTransport(2, 5.0); // 2 beats/s, currentTime = 5.0s (beat 10)
    const synth     = mockInstrument(transport.context);
    const input     = new DefaultInput(transport.context, synth);

    const seq = Sequence.from({
        events: [
            [0, 'note', 'C4', 0.5, 16]  // cold start at transport beat 10, sequence beat 4 -> onset at beat 6 (3.0s)
        ]
    });

    const sequencer = new Sequencer(transport, ids, events, seq, 1);
    sequencer.pipe(input);
    sequencer.start(10, 4);

    events.release();
    sequencer.push({ b1: 10, b2: 11 });

    // Also verify negative time (-2.0s) directly when currentTime = 5.0s -> offset = 7.0s
    send(input, events, events.writeStart(-2.0, 1, 48, 0.5, 0, 99));

    equals(synth.log, [
        ['start', 1, 5.0, 60, 0.5, 2.0],
        ['start', 2, 5.0, 48, 0.5, 7.0]
    ]);
});

Deno.test('DefaultInput dispatches control (AudioParam + property) and ignores chord events', () => {
    const events = new Events();
    const synth  = mockInstrument({ currentTime: 0 });
    const input  = new DefaultInput(synth.context, synth);

    // AudioParam curves on synth.gain (times and durations already in seconds)
    send(input, events, events.writeControl(0, 1, packAddress(PARAMS.gain, CURVES.set),    0.25, 0));
    send(input, events, events.writeControl(1, 1, packAddress(PARAMS.gain, CURVES.linear), 0.75, 0));
    send(input, events, events.writeControl(2, 1, packAddress(PARAMS.gain, CURVES.target), 0.5,  0.2));
    send(input, events, events.writeControl(3, 1, packAddress(PARAMS.gain, CURVES.hold),   0,    0));
    send(input, events, events.writeControl(4, 1, packAddress(PARAMS.gain, CURVES.cancel), 0,    0));

    // Plain property on synth.pan (only set applies)
    send(input, events, events.writeControl(0.5, 1, packAddress(PARAMS.pan, CURVES.set),    -0.5, 0));
    send(input, events, events.writeControl(1.0, 1, packAddress(PARAMS.pan, CURVES.linear),  0.9, 0));

    // Chord event is currently a safe no-op
    send(input, events, events.writeChord(2, 1, 0, 2183170082, 1));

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
});

Deno.test('DefaultInput.stop() silences all active voices and marks stream done', () => {
    const events = new Events();
    const synth1 = mockInstrument({ currentTime: 10 });
    const input1 = new DefaultInput(synth1.context, synth1);

    send(input1, events, events.writeStart(10, 1, 60, 0.5, 0, 1));
    send(input1, events, events.writeStart(10, 1, 64, 0.5, 0, 2));
    input1.stop(12);
    is(input1.status, 'done');
    equals(synth1.log, [
        ['start',      1, 10, 60, 0.5],
        ['start',      2, 10, 64, 0.5],
        ['voice.stop', 1, 12],
        ['voice.stop', 2, 12]
    ]);

    // Default stop() time falls back to context.currentTime
    const synth2 = mockInstrument({ currentTime: 10 });
    const input2 = new DefaultInput(synth2.context, synth2);
    send(input2, events, events.writeStart(13, 1, 67, 0.5, 0, 3));
    input2.stop();
    is(input2.status, 'done');
    equals(synth2.log, [
        ['start',      1, 13, 67, 0.5],
        ['voice.stop', 1, 10]
    ]);
});

Deno.test('DefaultInput retains future-cued voices so earlier stops reschedule them and skips elapsed ones', () => {
    const events = new Events();
    const ctx    = { currentTime: 1.0 };
    const synth  = mockInstrument(ctx);
    const input  = new DefaultInput(ctx, synth);

    // Start voice 1 (id 5) and cue a future stop at t=1.5s (> currentTime 1.0s)
    send(input, events, events.writeStart(1.0, 1, 60, 0.5, 0, 5));
    send(input, events, events.writeStop(1.5,  1, 60, 0,   0, 5));

    // Later duplicate stop is ignored; earlier future stop reschedules to 1.3s
    send(input, events, events.writeStop(1.6,  1, 60, 0,   0, 5));
    send(input, events, events.writeStop(1.3,  1, 60, 0,   0, 5));

    // Immediate cut at backdated outputTime = 1.08s (<= currentTime 1.10s) reschedules and releases handle
    ctx.currentTime = 1.10;
    send(input, events, events.writeStop(1.08, 1, 60, 0,   0, 5));

    // Start voice 2 (id 6), cue stop at 1.2s, advance clock past 1.2s -> input.stop() skips elapsed voice
    send(input, events, events.writeStart(1.1, 1, 64, 0.5, 0, 6));
    send(input, events, events.writeStop(1.2,  1, 64, 0,   0, 6));
    // Start voice 3 (id 7), cue stop at 2.0s -> input.stop(1.5) cuts still-future voice
    send(input, events, events.writeStart(1.1, 1, 67, 0.5, 0, 7));
    send(input, events, events.writeStop(2.0,  1, 67, 0,   0, 7));

    ctx.currentTime = 1.5;
    input.stop(1.5);

    equals(synth.log, [
        ['start',      1, 1.0,  60, 0.5],
        ['voice.stop', 1, 1.5],
        ['voice.stop', 1, 1.3],
        ['voice.stop', 1, 1.08],
        ['start',      2, 1.1,  64, 0.5],
        ['voice.stop', 2, 1.2],
        ['start',      3, 1.1,  67, 0.5],
        ['voice.stop', 3, 2.0],
        ['voice.stop', 3, 1.5]
    ]);
});
