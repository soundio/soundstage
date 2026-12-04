
import {
    assertEquals as equals,
    assertStrictEquals as is,
    assertAlmostEquals as approx,
    assertThrows as throws
} from 'jsr:@std/assert@1';

import { Consumer } from 'fn/stream/stream.js';
import Sequence     from 'sequence/modules/sequence.js';
import { TYPES }    from 'sequence/modules/event/types.js';
import { CURVES }       from 'sequence/modules/event/curves.js';
import Transform        from 'sequence/modules/transform.js';
import { timeAtBeatOfAutomation, beatAtTimeOfAutomation } from '../automation.js';
import { polyfillCancelAndHold } from '../param/cancel-and-hold.js';
import config         from '../config.js';
import { timeAtDomTime, domTimeAtTime } from '../context.js';
import StageObject    from '../stage-object.js';
import Events         from '../events.js';
import NoteIdentifier from '../events/note-identifier.js';
import Event        from '../events/event.js';
import StartEvent   from '../events/start.js';
import StopEvent    from '../events/stop.js';
import ControlEvent from '../events/control.js';
import ChordEvent   from '../events/chord.js';
import Sequencer    from '../sequencer.js';


// 60 BPM (1 beat/sec) mock transport so beat === time in beat-domain tests
const transport = {
    timeAtBeat: (beat) => beat,
    rateAtTime: () => 1
};


function collect(sequencer) {
    const out = [];
    const consumer = new Consumer();
    consumer.push = (ev) => {
        if (ev instanceof StopEvent) {
            const id = ev.events.u8[Event.BYTES * ev.index + 23];
            out.push({ type: 'stop', beat: ev[0], target: ev.target, pitch: ev[2], gain: ev[3], id });
        }
        else if (ev instanceof StartEvent) {
            const id = ev.events.u8[Event.BYTES * ev.index + 23];
            out.push({ type: 'start', beat: ev[0], target: ev.target, pitch: ev[2], gain: ev[3], id });
        }
        else if (ev instanceof ControlEvent) {
            out.push({ type: 'control', beat: ev[0], target: ev.target, param: ev.name, curve: ev.curve, value: ev[3], duration: ev[4] });
        }
        else if (ev instanceof ChordEvent) {
            out.push({ type: 'chord', beat: ev[0], target: ev.target, root: ev.root, number: ev[2], hsid: ev[3], duration: ev[4] });
        }
    };
    sequencer.pipe(consumer);
    return out;
}


Deno.test('NoteIdentifier per-target counter wraps 255 -> 1 and persists across events.release()', () => {
    const ids    = new NoteIdentifier();
    const events = new Events(8, 32);

    is(ids.createId(1), 1);
    is(ids.createId(1), 2);
    is(ids.createId(2), 1);

    // Persists across frame reset
    events.release();
    is(ids.createId(1), 3);
    is(ids.createId(2), 2);

    // Wraps 255 -> 1 (skipping 0)
    for (let n = 4; n <= 255; n++) is(ids.createId(1), n);
    is(ids.createId(1), 1);
    is(ids.createId(1), 2);

    // Grows automatically for targets >= 256
    is(ids.createId(500), 1);
    is(ids.createId(500), 2);
});

Deno.test('Sequencer splits notes into start/stop across frames with matching note ids', () => {
    const seq = Sequence.from({
        events: [
            [0,    'note', 'C4', 0.5, 0.25],  // starts & stops in frame [0, 1)
            [0.5,  'note', 'E4', 0.5, 1.0],   // starts in [0, 1), stops in [1, 2)
            [0.75, 'note', 'E4', 0.25, 0.5]   // overlapping same pitch, distinct id
        ]
    });

    const ids    = new NoteIdentifier();
    const events = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 3);
    const out = collect(sequencer, events);

    sequencer.start(0);

    // Frame 1: [0, 1)
    events.release();
    sequencer.push({ b1: 0, b2: 1 });

    is(out.length, 4);
    is(out[0].type, 'start'); is(out[0].beat, 0);    is(out[0].target, 3); is(out[0].pitch, 60); is(out[0].id, 1);
    is(out[1].type, 'stop');  is(out[1].beat, 0.25); is(out[1].target, 3); is(out[1].pitch, 60); is(out[1].id, 1);
    is(out[2].type, 'start'); is(out[2].beat, 0.5);  is(out[2].target, 3); is(out[2].pitch, 64); is(out[2].id, 2);
    is(out[3].type, 'start'); is(out[3].beat, 0.75); is(out[3].target, 3); is(out[3].pitch, 64); is(out[3].id, 3);

    // Frame 2: [1, 2)
    out.length = 0;
    events.release();
    sequencer.push({ b1: 1, b2: 2 });

    is(out.length, 2);
    // Chronological order: 1.25 (id 3) before 1.5 (id 2)
    is(out[0].type, 'stop'); is(out[0].beat, 1.25); is(out[0].pitch, 64); is(out[0].id, 3);
    is(out[1].type, 'stop'); is(out[1].beat, 1.5);  is(out[1].pitch, 64); is(out[1].id, 2);
});

Deno.test('Sequencer emits control and chord events preserving u32 hsid', () => {
    const seq = Sequence.from({
        events: [
            [0,   'control', 'gain.linear', 0.5, 1],
            [0.5, 'chord',   'C', '∆', 2]
        ]
    });

    const ids    = new NoteIdentifier();
    const events = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 7);
    const out = collect(sequencer, events);

    sequencer.start(0);
    sequencer.push({ b1: 0, b2: 1 });

    is(out.length, 2);
    is(out[0].type, 'control');
    is(out[0].beat, 0);
    is(out[0].target, 7);
    is(out[0].param, 'gain');
    is(out[0].curve, 'linear');
    is(out[0].value, 0.5);
    is(out[0].duration, 1);

    is(out[1].type, 'chord');
    is(out[1].beat, 0.5);
    is(out[1].target, 7);
    is(out[1].number, 0);
    is(out[1].root, 'C');
    is(out[1].hsid, seq.events[1][3]);
    is(out[1].duration, 2);
});

Deno.test('Sequencer bubbles nested sequence events with target and clamps to duration', () => {
    const seq = Sequence.from({
        events: [
            [0, 'sequence', 1, 10, 2],
            [1, 'sequence', 2, 20, 4]
        ],
        sequences: [
            {
                id: 1,
                events: [
                    [0,   'note', 'C4', 0.5, 0.5],
                    [1.5, 'note', 'D4', 0.5, 2.0]  // extends past sequence event duration (2), must clamp stop to beat 2
                ]
            },
            {
                id: 2,
                events: [
                    [0, 'note', 'G4', 0.5, 0.5],   // plays at beat 1 on target 20
                    [2, 'note', 'A4', 0.5, 0.5]    // plays at beat 3 on target 20
                ]
            }
        ]
    });

    const ids    = new NoteIdentifier();
    const events = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 0);
    const out = collect(sequencer, events);

    sequencer.start(0);

    // Play in 1-beat frames across [0, 4)
    for (let b = 0; b < 4; b++) {
        events.release();
        sequencer.push({ b1: b, b2: b + 1 });
    }

    // Verify all events, targets, chronological order, and clamped stop at beat 2
    equals(out.map((e) => [e.type, e.beat, e.target, e.pitch, e.id]), [
        ['start', 0,   10, 60, 1],
        ['stop',  0.5, 10, 60, 1],
        ['start', 1,   20, 67, 1],
        ['stop',  1.5, 20, 67, 1],
        ['start', 1.5, 10, 62, 2],
        ['stop',  2,   10, 62, 2],
        ['start', 3,   20, 69, 2],
        ['stop',  3.5, 20, 69, 2]
    ]);
});

Deno.test('Sequencer applies SequenceEvent transforms (transpose, rate, displace)', () => {
    const seq = Sequence.from({
        events: [
            [1, 'sequence', 1, 5, 4, 'rate', 2, 'transpose', 7]
        ],
        sequences: [
            {
                id: 1,
                events: [
                    [0, 'note', 'C4', 0.5, 1],   // rate 2 -> beat 1 + 0, dur 0.5; transpose +7 -> G4 (67)
                    [2, 'note', 'E4', 0.5, 1]    // rate 2 -> beat 1 + 1 = 2, dur 0.5; transpose +7 -> B4 (71)
                ]
            }
        ]
    });

    const ids    = new NoteIdentifier();
    const events = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 0);
    const out = collect(sequencer, events);

    sequencer.start(0);
    for (let b = 0; b < 3; b++) {
        events.release();
        sequencer.push({ b1: b, b2: b + 1 });
    }

    equals(out.map((e) => [e.type, e.beat, e.target, e.pitch]), [
        ['start', 1,   5, 67],
        ['stop',  1.5, 5, 67],
        ['start', 2,   5, 71],
        ['stop',  2.5, 5, 71]
    ]);
});

Deno.test('Sequencer honours rate events inside a sequence', () => {
    const seq = Sequence.from({
        events: [
            [0, 'rate', 'set', 2],         // double speed: 2 beats per transport beat
            [0, 'note', 'C4', 0.5, 1],      // transport 0 .. 0.5
            [2, 'note', 'E4', 0.5, 1]       // transport 1 .. 1.5
        ]
    });

    const ids    = new NoteIdentifier();
    const events = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 1);
    const out = collect(sequencer, events);

    sequencer.start(0);
    for (let b = 0; b < 2; b++) {
        events.release();
        sequencer.push({ b1: b, b2: b + 1 });
    }

    is(out.length, 4);
    approx(out[0].beat, 0,   1e-6); is(out[0].type, 'start'); is(out[0].pitch, 60);
    approx(out[1].beat, 0.5, 1e-6); is(out[1].type, 'stop');  is(out[1].pitch, 60);
    approx(out[2].beat, 1,   1e-6); is(out[2].type, 'start'); is(out[2].pitch, 64);
    approx(out[3].beat, 1.5, 1e-6); is(out[3].type, 'stop');  is(out[3].pitch, 64);
});

Deno.test('Sequencer.stop(location) flushes pending note stops at stopLocation', () => {
    const seq = Sequence.from({
        events: [
            [0, 'note', 'C4', 0.5, 8],   // long note
            [2, 'note', 'E4', 0.5, 1]    // after stopLocation, must not fire
        ]
    });

    const ids    = new NoteIdentifier();
    const events = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 4);
    const out = collect(sequencer, events);

    sequencer.start(0);
    sequencer.stop(1.5);

    events.release();
    sequencer.push({ b1: 0, b2: 1 });
    is(out.length, 1);
    is(out[0].type, 'start');
    is(out[0].beat, 0);

    events.release();
    sequencer.push({ b1: 1, b2: 2 });
    is(out.length, 2);
    is(out[1].type, 'stop');
    is(out[1].beat, 1.5);
    is(out[1].id, out[0].id);

    // Subsequent frames after stop do nothing
    events.release();
    sequencer.push({ b1: 2, b2: 3 });
    is(out.length, 2);
});

Deno.test('Sequencer picks up live edits between frames', () => {
    const seq = Sequence.from({
        events: [
            [0, 'note', 'C4', 0.5, 0.5]
        ]
    });

    const ids    = new NoteIdentifier();
    const events = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 2);
    const out = collect(sequencer, events);

    sequencer.start(0);

    events.release();
    sequencer.push({ b1: 0, b2: 1 });
    is(out.length, 2);

    // Live edit: insert a note at beat 1.25 before frame [1, 2) arrives
    seq.create(1.25, 'note', 'G4', 0.5, 0.5);

    events.release();
    sequencer.push({ b1: 1, b2: 2 });
    is(out.length, 4);
    is(out[2].type, 'start'); is(out[2].beat, 1.25); is(out[2].pitch, 67);
    is(out[3].type, 'stop');  is(out[3].beat, 1.75); is(out[3].pitch, 67);
});

Deno.test('Sequencer orders stop before start at identical beats', () => {
    const seq = Sequence.from({
        events: [
            [0,   'note', 'C4', 0.5, 0.5],
            [0.5, 'note', 'C4', 0.5, 0.5]
        ]
    });

    const ids    = new NoteIdentifier();
    const events = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 1);
    const out = collect(sequencer, events);

    sequencer.start(0);
    sequencer.push({ b1: 0, b2: 1 });

    equals(out.map((e) => [e.type, e.beat, e.id]), [
        ['start', 0,   1],
        ['stop',  0.5, 1],
        ['start', 0.5, 2]
    ]);
});

Deno.test('Sequencer.beatAtLocation() and .locationAtBeat() round-trip with startLocation, startBeat, and rates', () => {
    const seq = Sequence.from({
        events: [
            [0, 'rate', 'set', 2],   // 2 sequence beats per transport beat
            [4, 'rate', 'set', 1]    // 1 sequence beat per transport beat from beat 4
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = Sequencer.from(transport, ids, events, seq);

    // Before start (origin = 0):
    approx(sequencer.locationAtBeat(0), 0, 1e-6);
    approx(sequencer.locationAtBeat(4), 2, 1e-6);
    approx(sequencer.locationAtBeat(6), 4, 1e-6);
    approx(sequencer.beatAtLocation(2), 4, 1e-6);
    approx(sequencer.beatAtLocation(4), 6, 1e-6);

    // Started at transport location 10, beginning at sequence beat 4:
    sequencer.start(10, 4);
    approx(sequencer.locationAtBeat(4), 10, 1e-6);
    approx(sequencer.locationAtBeat(6), 12, 1e-6);
    approx(sequencer.beatAtLocation(10), 4, 1e-6);
    approx(sequencer.beatAtLocation(12), 6, 1e-6);
});

Deno.test('Sequencer cold start in middle of sequence chases spanning notes with past onset beat', () => {
    const seq = Sequence.from({
        events: [
            [0, 'note',     'C4', 0.5, 6],   // spans beat 4 -> chased with past onset beat 6, stops at 12
            [0, 'sequence', 1, 12, 8]        // active across [0, 8) -> MUST enter at beat 4
        ],
        sequences: [
            {
                id: 1,
                events: [
                    [2,   'note', 'D4', 0.5, 1],    // ends at beat 3 < 4 -> skipped
                    [3,   'note', 'F4', 0.5, 2],    // spans beat 4 -> chased with past onset beat 9, stops at 11
                    [4.5, 'note', 'E4', 0.5, 0.5]   // in [4, 5) -> plays at transport beat 10.5
                ]
            }
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 1);
    const out       = collect(sequencer, events);

    // Start at transport location 10 from sequence beat 4
    sequencer.start(10, 4);

    events.release();
    sequencer.push({ b1: 10, b2: 11 });
    equals(out.map((e) => [e.type, e.beat, e.target, e.pitch]), [
        ['start', 6,    1,  60],   // root C4 chased 4 beats in the past
        ['start', 9,    12, 65],   // nested F4 chased 1 beat in the past
        ['start', 10.5, 12, 64]    // nested E4 normal onset
    ]);

    out.length = 0;
    events.release();
    sequencer.push({ b1: 11, b2: 12 });
    equals(out.map((e) => [e.type, e.beat, e.target, e.pitch]), [
        ['stop', 11, 12, 65],
        ['stop', 11, 12, 64]
    ]);

    out.length = 0;
    events.release();
    sequencer.push({ b1: 12, b2: 13 });
    equals(out.map((e) => [e.type, e.beat, e.target, e.pitch]), [
        ['stop', 12, 1, 60]
    ]);
});

Deno.test('Sequencer 3-level nesting with inherited target, stacked transforms, gain, and clamping', () => {
    const seq = Sequence.from({
        events: [
            // Level 1: track targeting object 9, starting at beat 2, duration 3 (clamps at transport beat 5), transpose +2
            [2, 'sequence', 1, 9, 3, 'transpose', 2]
        ],
        sequences: [
            {
                id: 1,
                events: [
                    // Level 2: pattern with TARGET = 0 (inherits 9), starts at beat 0, displace +0.5, transpose +5, gain 0.5
                    [0, 'sequence', 2, 0, 0, 'displace', 0.5, 'transpose', 5, 'gain', 0.5]
                ]
            },
            {
                id: 2,
                events: [
                    // Raw beat 0 -> displace +0.5 -> +2 -> transport beat 2.5; C4 (60) +5 +2 = G4 (67); gain 0.8 * 0.5 = 0.4
                    [0, 'note', 'C4', 0.8, 0.5],
                    // Raw beat 2 -> displace +0.5 -> +2 -> transport beat 4.5, dur 2 -> stop clamped to Level 1 stop (5)
                    [2, 'note', 'C4', 0.8, 2.0]
                ]
            }
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 0);
    const out       = collect(sequencer, events);

    sequencer.start(0);
    for (let b = 0; b < 6; b++) {
        events.release();
        sequencer.push({ b1: b, b2: b + 1 });
    }

    equals(out.map((e) => [e.type, e.beat, e.target, e.pitch]), [
        ['start', 2.5, 9, 67],
        ['stop',  3.0, 9, 67],
        ['start', 4.5, 9, 67],
        ['stop',  5.0, 9, 67]
    ]);
    approx(out[0].gain, 0.4, 1e-5);
});

Deno.test('Two Sequencers sharing one Events buffer mint collision-free note ids for the same target', () => {
    const seqA = Sequence.from({ events: [[0, 'note', 'C4', 0.5, 1]] });
    const seqB = Sequence.from({ events: [[0, 'note', 'C4', 0.5, 1]] });

    const ids    = new NoteIdentifier();
    const events = new Events();
    const sA     = new Sequencer(transport, ids, events, seqA, 5);
    const sB     = new Sequencer(transport, ids, events, seqB, 5);
    const outA   = collect(sA, events);
    const outB   = collect(sB, events);

    sA.start(0);
    sB.start(0);

    events.release();
    sA.push({ b1: 0, b2: 0.5 });
    sB.push({ b1: 0, b2: 0.5 });

    is(outA.length, 1);
    is(outB.length, 1);
    is(outA[0].target, 5);
    is(outB[0].target, 5);
    is(outA[0].id, 1);
    is(outB[0].id, 2);
});

Deno.test('Sequencer.stop(location) returns to idle and allows restart from same or different beat', () => {
    const seq = Sequence.from({
        events: [
            [0,   'note', 'C4', 0.5, 4],    // long note across stop
            [2,   'note', 'E4', 0.5, 0.5],  // after resume point
            [0.5, 'note', 'G4', 0.5, 0.5]
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 2);
    const out       = collect(sequencer, events);

    // 1. Play [0, 1.5), stop at 1.5
    sequencer.start(0);
    sequencer.stop(1.5);

    events.release();
    sequencer.push({ b1: 0, b2: 1 });
    events.release();
    sequencer.push({ b1: 1, b2: 2 });

    // Sequencer stays alive (not 'done') after stop(location)
    is(sequencer.status, undefined);
    equals(out.map((e) => [e.type, e.beat, e.pitch]), [
        ['start', 0,   60],
        ['start', 0.5, 67],
        ['stop',  1.0, 67],
        ['stop',  1.5, 60]
    ]);

    // 2. Scenario (a): Resume from same sequence beat (1.5) at transport beat 5
    out.length = 0;
    sequencer.start(5, 1.5);
    sequencer.stop(6);

    events.release();
    sequencer.push({ b1: 5, b2: 6 });

    // C4 [0, dur 4] spans beat 1.5 -> chased at past onset 3.5, flushed at stop(6);
    // E4 at sequence beat 2 maps to transport beat 5.5
    equals(out.map((e) => [e.type, e.beat, e.pitch]), [
        ['start', 3.5, 60],
        ['start', 5.5, 64],
        ['stop',  6.0, 60],
        ['stop',  6.0, 64]
    ]);

    // 3. Scenario (b): Restart from beat 0 at transport beat 10
    out.length = 0;
    sequencer.start(10, 0);

    events.release();
    sequencer.push({ b1: 10, b2: 11 });
    equals(out.map((e) => [e.type, e.beat, e.pitch]), [
        ['start', 10,   60],
        ['start', 10.5, 67]
    ]);

    // 4. Permanent teardown with stop() (no args) flushes pending stops and sets status = 'done'
    out.length = 0;
    events.release();
    sequencer.stop();
    is(sequencer.status, 'done');
    equals(out.map((e) => [e.type, e.beat, e.pitch]), [
        ['stop', 11, 60],
        ['stop', 11, 67]
    ]);
});

Deno.test('Sequencer.seek() splits a straddling frame cleanly with stop before start at cut', () => {
    const seq = Sequence.from({
        events: [
            [0,    'note', 'C4', 0.5, 1.0],
            [3.25, 'note', 'E4', 0.5, 2.0],  // still sounding across cut at 4.0 -> must flush at 4.0
            [3.75, 'note', 'G4', 0.5, 1.0]   // starts in pre-cut [3.5, 4.0) -> must also flush at 4.0
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 1);
    const out       = collect(sequencer, events);

    sequencer.start(0);

    // Frame [3.0, 3.5): starts E4
    events.release();
    sequencer.push({ b1: 3.0, b2: 3.5 });
    equals(out.map((e) => [e.type, e.beat, e.pitch, e.id]), [
        ['start', 3.25, 64, 1]
    ]);

    // Schedule loop-back seek at barline 4.0 -> beat 0
    sequencer.seek(4.0, 0);

    // Single frame [3.5, 4.5) straddling the cut at 4.0
    out.length = 0;
    events.release();
    sequencer.push({ b1: 3.5, b2: 4.5 });

    equals(out.map((e) => [e.type, e.beat, e.pitch, e.id]), [
        ['start', 3.75, 67, 2],  // pre-cut G4
        ['stop',  4.0,  64, 1],  // flushed E4 at cut (before new start!)
        ['stop',  4.0,  67, 2],  // flushed G4 at cut (before new start!)
        ['start', 4.0,  60, 3]   // post-cut C4 downbeat at 4.0
    ]);

    // Next frame [4.5, 5.5): C4 stops at 5.0
    out.length = 0;
    events.release();
    sequencer.push({ b1: 4.5, b2: 5.5 });
    equals(out.map((e) => [e.type, e.beat, e.pitch, e.id]), [
        ['stop', 5.0, 60, 3]
    ]);
});

Deno.test('Sequencer.seek() while idle cues startBeat without starting', () => {
    const seq = Sequence.from({
        events: [[0, 'note', 'C4', 0.5, 0.5]]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 1);
    const out       = collect(sequencer, events);

    sequencer.seek(0, 4);
    is(sequencer.startLocation, undefined);
    is(sequencer.startBeat, 4);

    events.release();
    sequencer.push({ b1: 0, b2: 1 });
    is(out.length, 0);
});

Deno.test('Sequencer.start() retriggers while running, cancels pending stop, and warns on duplicate args', () => {
    const seq = Sequence.from({
        events: [
            [0, 'note', 'C4', 0.5, 4]
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 3);
    const out       = collect(sequencer, events);

    const warnings = [];
    const origWarn = console.warn;
    console.warn   = (...args) => warnings.push(args.join(' '));

    try {
        sequencer.start(0, 0);
        // Duplicate call with identical (location, beat) warns and is a no-op
        sequencer.start(0, 0);
        is(warnings.length, 1);

        events.release();
        sequencer.push({ b1: 0, b2: 1 });
        equals(out.map((e) => [e.type, e.beat, e.id]), [
            ['start', 0, 1]
        ]);

        // Schedule stop at 2, then cancel it by retriggering at 2 -> beat 0
        sequencer.stop(2);
        sequencer.start(2, 0);
        is(sequencer.stopLocation, undefined);

        // Duplicate queued retrigger also warns
        sequencer.start(2, 0);
        is(warnings.length, 2);

        out.length = 0;
        events.release();
        sequencer.push({ b1: 1.5, b2: 2.5 });

        equals(out.map((e) => [e.type, e.beat, e.id]), [
            ['stop',  2, 1],
            ['start', 2, 2]
        ]);

        // Still running after beat 2 (stop was cancelled)
        is(sequencer.startLocation, 2);
    }
    finally {
        console.warn = origWarn;
    }
});

Deno.test('Sequencer() requires transport, identifier, and events', () => {
    const seq    = Sequence.from({ events: [] });
    const ids    = new NoteIdentifier();
    const events = new Events(8, 32);
    throws(() => new Sequencer(null, ids, events, seq), Error);
    throws(() => new Sequencer({}, ids, events, seq), Error);
    throws(() => new Sequencer(transport, null, events, seq), Error);
    throws(() => new Sequencer(transport, ids, null, seq), Error);
});

Deno.test('Sequencer orders stop -> start -> control at identical beats, ignores idle stop(loc), accepts explicit identifier', () => {
    const seq = Sequence.from({
        events: [
            [0,   'note',    'C4', 0.5, 1],
            [1,   'control', 'gain', 'set', 0.8],
            [1,   'note',    'C4', 0.5, 1]
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events(16, 64);
    const sequencer = new Sequencer(transport, ids, events, seq, 1);

    // Calling stop(loc) while idle must not set a stray stopLocation
    sequencer.stop(5);
    is(sequencer.stopLocation, undefined);

    const out = collect(sequencer, events);
    sequencer.start(0);
    sequencer.push({ b1: 0, b2: 2 });

    // Confirm sequencer used the injected NoteIdentifier (minted ids 1 and 2)
    is(ids.createId(1), 3);

    // At beat 1: stop (prio 6) -> start (prio 5) -> control (prio 0)
    equals(out.map((e) => [e.type, e.beat]), [
        ['start',   0],
        ['stop',    1],
        ['start',   1],
        ['control', 1]
    ]);
});

Deno.test('timeAtBeatOfAutomation() and beatAtTimeOfAutomation() extrapolate linearly before start beat', () => {
    // Transport started at t0 = 0.5s, beat 0, rate 2 beats/s (120 BPM), tempo change to 4 at t = 2.5s (beat 4)
    const automation = [
        0.5, CURVES.set, 2, 0,
        2.5, CURVES.set, 4, 0
    ];
    const cache = { 0.5: 0 };

    // Negative beat: -2 beats before beat 0 at rate 2 -> 0.5 + (-2)/2 = -0.5s
    is(timeAtBeatOfAutomation(automation, -2, cache), -0.5);
    is(beatAtTimeOfAutomation(automation, -0.5, cache), -2);
    is(timeAtBeatOfAutomation(automation, 0, cache), 0.5);
    is(timeAtBeatOfAutomation(automation, 6, cache), 3.0);

    // Pre-start beat when transport resumed at beat 8 (t0 = 1.0s, rate 2): beat 4 -> -1.0s
    const resumedCache = { 1.0: 8 };
    const resumedAuto  = [1.0, CURVES.set, 2, 0];
    is(timeAtBeatOfAutomation(resumedAuto, 4, resumedCache), -1.0);
    is(beatAtTimeOfAutomation(resumedAuto, -1.0, resumedCache), 4);

    // Zero opening rate -> -Infinity for beats before start beat
    const stoppedAuto = [1.0, CURVES.set, 0, 0];
    is(timeAtBeatOfAutomation(stoppedAuto, -1, { 1.0: 0 }), -Infinity);
});

Deno.test('Sequencer frees voice ids on both same-frame and cross-frame stops while protecting held notes', () => {
    const raw = [[0, 'note', 'C2', 0.8, 300]]; // long drone -> id 1
    for (let n = 1; n <= 255; n++) {
        // Alternate same-frame (dur 0.25) and cross-frame (dur 1.5) short notes
        raw.push([n, 'note', 'C4', 0.5, n % 2 ? 0.25 : 1.5]);
    }
    const seq       = Sequence.from({ events: raw });
    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 7);
    const out       = collect(sequencer, events);

    sequencer.start(0);
    for (let b = 0; b < 258; b++) {
        events.release();
        sequencer.push({ b1: b, b2: b + 1 });
    }

    // Note 255 wrapped past 255: drone still holds id 1, so note 255 skipped 1 and got id 2
    const note255 = out.find((e) => e.type === 'start' && e.beat === 255);
    is(note255.id, 2);
    is(ids.createId(7), 3);
    // And drone hasn't stopped yet
    const droneStops = out.filter((e) => e.type === 'stop' && e.id === 1);
    is(droneStops.length, 0);

    // Stop at 260 flushes the drone and frees id 1
    sequencer.stop(260);
    events.release();
    sequencer.push({ b1: 259, b2: 261 });
    is(out.filter((e) => e.type === 'stop' && e.id === 1).length, 1);
});

Deno.test('Sequencer.timeAtBeat() and .beatAtTime() are rates-aware and compose across parent Sequencers', () => {
    // Mock transport at 2 beats/sec (120 BPM)
    const bpm120 = {
        timeAtBeat: (b) => b * 0.5,
        beatAtTime: (t) => t * 2
    };

    const ids    = new NoteIdentifier();
    const events = new Events();

    // Parent sequence runs at 2x local rate starting at transport location 4
    const parentSeq = Sequence.from({
        events: [
            [0, 'rate', 'set', 2]
        ]
    });
    const parent = new Sequencer(bpm120, ids, events, parentSeq, 0);
    parent.start(4);

    // Local beat 2 at 2x rate = +1 transport beat -> transport location 5 -> time 2.5s
    approx(parent.locationAtBeat(2), 5, 1e-6);
    approx(parent.timeAtBeat(2), 2.5, 1e-6);
    approx(parent.beatAtTime(2.5), 2, 1e-6);

    // Child sequencer runs on top of parent starting at parent beat 2, itself at 0.5x rate
    const childSeq = Sequence.from({
        events: [
            [0, 'rate', 'set', 0.5],
            [0, 'note', 'C4', 0.5, 1]
        ]
    });
    const child = new Sequencer(parent, ids, events, childSeq, 1);
    child.start(2);

    // Child local beat 1 at 0.5x -> parent beat 4 -> transport location 6 -> time 3.0s
    approx(child.locationAtBeat(1), 4, 1e-6);
    approx(child.timeAtBeat(1), 3.0, 1e-6);
    approx(child.beatAtTime(3.0), 1, 1e-6);

    // Pushing parent-beat frame [2, 5) to child emits C4 at t=2.5s..3.0s
    const out = collect(child, events);
    child.push({ b1: 2, b2: 5 });
    equals(out.map((e) => [e.type, e.beat, e.target, e.pitch]), [
        ['start', 2.5, 1, 60],
        ['stop',  3.0, 1, 60]
    ]);
});

Deno.test('Sequencer flushes nested child stops cleanly on live SequenceEvent deletion and seek()', () => {
    const seq = Sequence.from({
        events: [
            [0, 'sequence', 1, 2, 8]
        ],
        sequences: [
            {
                id: 1,
                events: [
                    [0, 'note', 'C4', 0.5, 6]
                ]
            }
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 0);
    const out       = collect(sequencer, events);

    sequencer.start(0);

    // Frame [0, 1): child sequence starts C4 (id 1) with deferred stop at 6
    sequencer.push({ b1: 0, b2: 1 });
    equals(out.map((e) => [e.type, e.beat, e.target, e.pitch, e.id]), [
        ['start', 0, 2, 60, 1]
    ]);

    // Seek at 1.5 back to beat 0 inside frame [1, 2): flushes child stop at 1.5 then restarts
    out.length = 0;
    events.release();
    sequencer.seek(1.5, 0);
    sequencer.push({ b1: 1, b2: 2 });
    equals(out.map((e) => [e.type, e.beat, e.target, e.pitch, e.id]), [
        ['stop',  1.5, 2, 60, 1],
        ['start', 1.5, 2, 60, 2]
    ]);

    // Live-delete the SequenceEvent mid-note before frame [2, 3): child stop flushes at 2
    seq.events.length = 0;
    if (seq.events.version !== undefined) seq.events.version++;
    out.length = 0;
    events.release();
    sequencer.push({ b1: 2, b2: 3 });
    equals(out.map((e) => [e.type, e.beat, e.target, e.pitch, e.id]), [
        ['stop', 2, 2, 60, 2]
    ]);
});

Deno.test('Sequencer constructor transform bubbles across root and nested child notes', () => {
    const seq = Sequence.from({
        events: [
            [0, 'note',     'C4', 0.8, 0.5],
            [0, 'sequence', 1, 2, 2, 'transpose', 2]
        ],
        sequences: [
            {
                id: 1,
                events: [
                    [0.5, 'note', 'C4', 0.5, 0.5]
                ]
            }
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const transform = Transform.of('transpose', 5, 'gain', 0.5);
    const sequencer = new Sequencer(transport, ids, events, seq, 1, transform);
    const out       = collect(sequencer, events);

    sequencer.start(0);
    sequencer.push({ b1: 0, b2: 2 });

    // Root note: C4 (60) + 5 = 65, gain 0.8 * 0.5 = 0.4
    // Child note: C4 (60) + 2 (child) + 5 (root) = 67, gain 0.5 * 0.5 = 0.25
    equals(out.map((e) => [e.type, e.beat, e.target, e.pitch, Math.round(e.gain * 100)]), [
        ['start', 0,   1, 65, 40],
        ['stop',  0.5, 1, 65, 40],
        ['start', 0.5, 2, 67, 25],
        ['stop',  1,   2, 67, 25]
    ]);
});

Deno.test('Sequencer.stop() before startLocation (lookahead loop/child cut) flushes stops, frees ids, and returns to idle', () => {
    const seq = Sequence.from({
        events: [
            [0, 'sequence', 1, 1, 8],
            [4, 'sequence', 2, 2, 4]
        ],
        sequences: [
            { id: 1, events: [[0, 'note', 'C3', 0.5, 8]] },
            { id: 2, events: [[0, 'note', 'G5', 0.5, 2]] }
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 0);
    const out       = collect(sequencer, events);

    // 1. Lookahead frame [3.7, 4.35) starts beat-4 child (child.startLocation = 4)
    sequencer.start(0);
    sequencer.push({ b1: 3.7, b2: 4.35 });
    equals(out.map((e) => [e.type, e.beat, e.target, e.pitch]), [
        ['start', 4, 2, 79]
    ]);

    // Stop at 3.9 (< child.startLocation 4): must flush child's G5 and return to idle
    out.length = 0;
    events.release();
    sequencer.stop(3.9);
    sequencer.push({ b1: 3.9, b2: 3.9 });
    is(sequencer.startLocation, undefined);
    is(sequencer.stopLocation,  undefined);
    equals(out.map((e) => [e.type, e.beat, e.target, e.pitch]), [
        ['stop', 3.9, 2, 79]
    ]);

    // 2. Lookahead frame [7.7, 8.35) fires a loop seek at cut = 8 (startLocation = 8)
    out.length = 0;
    events.release();
    sequencer.start(0);
    sequencer.seek(8, 0);
    sequencer.push({ b1: 7.7, b2: 8.35 });
    is(sequencer.startLocation, 8);
    equals(out.map((e) => [e.type, e.beat, e.target, e.pitch]), [
        ['start', 8, 1, 48]
    ]);

    // Stop at 7.84 (< root startLocation 8): must flush beat-8 C3 at 7.84 and return to idle
    out.length = 0;
    events.release();
    sequencer.stop(7.84);
    sequencer.push({ b1: 7.84, b2: 7.84 });
    is(sequencer.startLocation, undefined);
    is(sequencer.stopLocation,  undefined);
    equals(out.map((e) => [e.type, e.beat, e.target, e.pitch]), [
        ['stop', 7.84, 1, 48]
    ]);
});

Deno.test('Sequencer skips zero-duration notes and degenerate non-stopping frames', () => {
    const seq = Sequence.from({
        events: [
            [0, 'note', 'C4', 0.5, 0],
            [1, 'note', 'E4', 0.5, 0.5]
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 1);
    const out       = collect(sequencer, events);

    sequencer.start(0);
    // Degenerate zero-width frame while not stopping is a no-op
    sequencer.push({ b1: 0, b2: 0 });
    is(out.length, 0);

    // Zero-duration C4 is skipped; normal E4 plays cleanly
    sequencer.push({ b1: 0, b2: 2 });
    equals(out.map((e) => [e.type, e.beat, e.pitch]), [
        ['start', 1,   64],
        ['stop',  1.5, 64]
    ]);
});

Deno.test('timeAtDomTime() and domTimeAtTime() interpolate output timestamp with config.latencyCompensationOffset', () => {
    const ctx = {
        currentTime:   10.030,
        outputLatency: 0.020,
        getOutputTimestamp: () => ({ contextTime: 10.000, performanceTime: 5000 })
    };

    try {
        config.latencyCompensationOffset = 0;
        // 5ms after stamp.performanceTime -> 10.005s
        approx(timeAtDomTime(ctx, 5005), 10.005, 1e-9);
        approx(domTimeAtTime(ctx, 10.005), 5005, 1e-9);

        // Positive offset shifts live time toward currentTime
        config.latencyCompensationOffset = 0.015;
        approx(timeAtDomTime(ctx, 5005), 10.020, 1e-9);
        approx(domTimeAtTime(ctx, 10.020), 5005, 1e-9);

        // Fallback before first audio callback (performanceTime === 0)
        const coldCtx = {
            currentTime:   0.050,
            outputLatency: 0.020,
            getOutputTimestamp: () => ({ contextTime: 0, performanceTime: 0 })
        };
        config.latencyCompensationOffset = 0;
        approx(timeAtDomTime(coldCtx, 1000), 0.030, 1e-9);
    }
    finally {
        config.latencyCompensationOffset = 0;
    }
});

Deno.test('Sequencer immediate .stop() / .start() / .seek() inside lookahead flushes stops and backfills cleanly', () => {
    // 120 BPM mock transport with live Frames frontier
    const ctx = { currentTime: 1.020 };
    const liveTransport = {
        context: ctx,
        status:  'running',
        frames:  { currentTime: 0 },
        timeAtBeat: (b) => b * 0.5,
        beatAtTime: (t) => t * 2
    };

    const seq = Sequence.from({
        events: [
            [0, 'control', 'frequency.set',         320],
            [0, 'note',    'C4', 0.8, 4],
            [0.5, 'note',  'E4', 0.5, 0.5],
            [2, 'control', 'frequency.exponential', 1800]
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(liveTransport, ids, events, seq, 1);
    const out       = collect(sequencer, events);

    // Initial lookahead frame [0, 2.65) -> t = [0, 1.325s), updating Frames.currentTime after push
    sequencer.start(0);
    sequencer.push({ b1: 0, b2: 2.65 });
    liveTransport.frames.currentTime = 1.325;
    out.length = 0;

    // 1. Live stop at backdated outputTime = 1.000s (beat 2.00 <= frontier 2.65):
    //    flushes note stop synchronously without emitting param.hold
    sequencer.stop(2.0);
    is(sequencer.startLocation, undefined);
    equals(out.map((e) => [e.type, e.beat, e.param || e.pitch, e.curve || e.id]), [
        ['stop', 1.0, 60, 1]
    ]);

    // 2. Immediately followed by .start(2.0, 0) at same backdated outputTime = 1.000s:
    //    backfills [2.0, 2.65) immediately; beat 0 starts at 1.000s (< currentTime 1.020s)
    //    so StageObject.push() clamps to 1.020s with offset = 0.020s!
    const started = [];
    const params  = [];
    class TestSynth extends StageObject {
        constructor(t) {
            super(t, undefined, 0);
            this.frequency = {
                setValueAtTime(v, t)               { params.push(['set', v, t]); },
                exponentialRampToValueAtTime(v, t) { params.push(['exponential', v, t]); },
                cancelAndHoldAtTime(t)             { params.push(['hold', 0, t]); }
            };
        }

        start(time, pitch, gain, offset) {
            started.push([time, pitch, offset || 0]);
        }

        stop() {}
    }
    const synth = new TestSynth(liveTransport);
    sequencer.pipe(synth);

    out.length = 0;
    sequencer.start(2.0, 0);
    equals(out.map((e) => [e.type, e.beat, e.param || e.pitch, e.curve || e.id]), [
        ['start',   1.0,  60,          3],
        ['control', 1.0,  'frequency', 'set'],
        ['start',   1.25, 64,          4],
        ['control', 2.0,  'frequency', 'exponential']
    ]);
    // Beat 0 note got offset = currentTime (1.020) - outputTime (1.000) = 0.020s!
    is(started.length, 2);
    approx(started[0][0], 1.020, 1e-6);
    is(started[0][1], 60);
    approx(started[0][2], 0.020, 1e-6);
    // Beat 0.5 note is in the future (1.250s > 1.020s) with offset = 0
    approx(started[1][0], 1.250, 1e-6);
    is(started[1][1], 64);
    is(started[1][2], 0);

    // 3. Immediate .seek(2.2, 0) while running: flushes active stops and holds the stale future
    //    frequency ramp at 2.2 (t=1.1s) BEFORE scheduling new frequency.set and lookahead ramp!
    out.length    = 0;
    params.length = 0;
    sequencer.seek(2.2, 0);
    equals(out.map((e) => [e.type, Math.round(e.beat * 1000) / 1000, e.param || e.pitch, e.curve || e.id]), [
        ['stop',    1.1, 60,          3],
        ['stop',    1.1, 64,          4],
        ['start',   1.1, 60,          5],
        ['control', 1.1, 'frequency', 'hold'],
        ['control', 1.1, 'frequency', 'set'],
        ['control', 2.1, 'frequency', 'exponential']
    ]);
    equals(params.map(([c, v, t]) => [c, v, Math.round(t * 1000) / 1000]), [
        ['hold',        0,    1.1],
        ['set',         320,  1.1],
        ['exponential', 1800, 2.1]
    ]);

    // 4. Subsequent frame [2.65, 3.0) picks up seamlessly from frontier (emits beat 0.5 at 2.7 -> t=1.35s)
    out.length = 0;
    liveTransport.frames.currentTime = 1.5;
    events.release();
    sequencer.push({ b1: 2.65, b2: 3.0 });
    equals(out.map((e) => [e.type, e.beat, e.pitch]), [
        ['start', 1.35, 64]
    ]);
});

Deno.test('Sequencer future .stop(location) defers and emits note stops at stopLocation without param.hold', () => {
    const seq = Sequence.from({
        events: [
            [0, 'control', 'gain.linear', 0.8],
            [0, 'note',    'C4', 0.5, 4]
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 1);
    const out       = collect(sequencer, events);

    sequencer.start(0);
    sequencer.push({ b1: 0, b2: 1 });
    out.length = 0;

    // Schedule stop in the future (2.5 > frontier 1): must NOT flush yet
    sequencer.stop(2.5);
    is(out.length, 0);
    is(sequencer.stopLocation, 2.5);

    // Frame [2, 3) reaches 2.5 -> flushes note stop at 2.5 without param.hold
    events.release();
    sequencer.push({ b1: 2, b2: 3 });
    is(sequencer.startLocation, undefined);
    equals(out.map((e) => [e.type, e.beat, e.param || e.pitch, e.curve || e.id]), [
        ['stop', 2.5, 60, 1]
    ]);
});

Deno.test('Sequencer pulls already-emitted lookahead stops earlier on cut (including evicted children)', () => {
    // 120 BPM live transport (2 beats/sec -> time = beat * 0.5)
    const ctx = { currentTime: 0.720 };
    const liveTransport = {
        context: ctx,
        status:  'running',
        frames:  { currentTime: 0 },
        timeAtBeat:    (b) => b * 0.5,
        beatAtTime:    (t) => t * 2,
        timeAtDomTime: ()  => ctx.currentTime - 0.015
    };

    const seq = Sequence.from({
        events: [
            // Child finishes at beat 2.0 (t=1.0s), evicted before Stop at beat 1.41 (t=0.705s)
            [0, 'sequence', 1, 2, 2]
        ],
        sequences: [
            {
                id: 1,
                events: [
                    [0,   'note', 'C5',  0.5, 0.5],  // ends t=0.25s (already elapsed before cut)
                    [0.5, 'note', 'E♭5', 0.5, 1.25], // ends t=0.875s (cued in lookahead past cut!)
                    [1.5, 'note', 'B♭5', 0.5, 0.4]   // starts t=0.75s, ends t=0.95s (both past cut!)
                ]
            }
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(liveTransport, ids, events, seq, 0);
    const out       = collect(sequencer, events);

    // Frame 1 [0, 2.1): emits all 3 notes & stops AND finishes/returns child 1 to idle
    sequencer.start(0);
    sequencer.push({ b1: 0, b2: 2.1 });
    liveTransport.frames.currentTime = 1.05;

    // Frame 2 [2.1, 2.5): child 1 is now evicted while outputTime is still 0.705s (beat 1.41)
    events.release();
    sequencer.push({ b1: 2.1, b2: 2.5 });
    liveTransport.frames.currentTime = 1.25;
    out.length = 0;

    // Stop at speaker outputTime = 0.705s (beat 1.41):
    // C5 (ended 0.25s) is elapsed and pruned; E♭5 (0.875s) and B♭5 (0.95s) are pulled to 0.705s!
    sequencer.stop(1.41);
    equals(out.map((e) => [e.type, Math.round(e.beat * 1000) / 1000, e.target, e.pitch, e.id]), [
        ['stop', 0.705, 2, 75, 2],
        ['stop', 0.705, 2, 82, 3]
    ]);
});

Deno.test('Sequencer future cut inside lookahead updates cued stops and allows earlier second cut', () => {
    const ctx = { currentTime: 0.200 };
    const liveTransport = {
        context: ctx,
        status:  'running',
        frames:  { currentTime: 0 },
        timeAtBeat:    (b) => b * 0.5,
        beatAtTime:    (t) => t * 2,
        timeAtDomTime: ()  => ctx.currentTime
    };

    const seq = Sequence.from({
        events: [
            [0, 'note', 'C4', 0.5, 1.0], // ends t=0.5s (id 1)
            [0, 'note', 'E4', 0.5, 1.8]  // ends t=0.9s (id 2)
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(liveTransport, ids, events, seq, 1);
    const out       = collect(sequencer, events);

    // Frame [0, 2.0) -> t=[0, 1.0s): both stops are cued in the future
    sequencer.start(0);
    sequencer.push({ b1: 0, b2: 2.0 });
    liveTransport.frames.currentTime = 1.0;
    out.length = 0;

    // 1. Seek at future beat 1.2 (t=0.6s): C4 (0.5s <= 0.6s) untouched; E4 (0.9s > 0.6s) pulled to 0.6s
    sequencer.seek(1.2, 0);
    const stops1 = out.filter((e) => e.type === 'stop');
    equals(stops1.map((e) => [Math.round(e.beat * 1000) / 1000, e.id]), [
        [0.6, 2]
    ]);

    // 2. Immediate stop at beat 0.4 (t=0.2s): C4 (0.5s), E4 (updated to 0.6s), AND post-seek notes (ids 3,4) all pulled to 0.2s!
    out.length = 0;
    sequencer.stop(0.4);
    equals(out.map((e) => [e.type, Math.round(e.beat * 1000) / 1000, e.id]), [
        ['stop', 0.2, 3],
        ['stop', 0.2, 4],
        ['stop', 0.2, 1],
        ['stop', 0.2, 2]
    ]);
});

Deno.test('Sequencer looks ahead for linear/exponential control ramps without duplicates or crossing non-ramp barriers', () => {
    const seq = Sequence.from({
        events: [
            [0, 'control', 'frequency.set',         320],
            [2, 'control', 'frequency.exponential', 1800],
            [4, 'control', 'frequency.exponential', 380],
            [6, 'control', 'frequency.set',         400],
            [8, 'control', 'frequency.linear',      2000],
            [3, 'control', 'gain.linear',           0.25]
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 1);
    const out       = collect(sequencer, events);

    sequencer.start(0);

    // Frame [0, 1): emits freq.set(0), looks ahead to freq.exp(2) and gain.linear(3) (NOT beat 4 or 8!)
    events.release();
    sequencer.push({ b1: 0, b2: 1 });
    equals(out.map((e) => [e.beat, e.param, e.curve, e.value]), [
        [0, 'frequency', 'set',         320],
        [2, 'frequency', 'exponential', 1800],
        [3, 'gain',      'linear',      0.25]
    ]);

    // Frame [1, 2): both ramps already emitted -> zero duplicates
    out.length = 0;
    events.release();
    sequencer.push({ b1: 1, b2: 2 });
    is(out.length, 0);

    // Frame [2, 3): skips already-emitted freq.exp(2) and looks ahead to freq.exp(4)
    out.length = 0;
    events.release();
    sequencer.push({ b1: 2, b2: 3 });
    equals(out.map((e) => [e.beat, e.param, e.curve, e.value]), [
        [4, 'frequency', 'exponential', 380]
    ]);

    // Frame [3, 4): skips already-emitted gain.linear(3); freq.exp(4) already emitted -> empty
    out.length = 0;
    events.release();
    sequencer.push({ b1: 3, b2: 4 });
    is(out.length, 0);

    // Frame [4, 5): skips freq.exp(4); next freq event is set(6) -> barrier blocks linear(8)!
    out.length = 0;
    events.release();
    sequencer.push({ b1: 4, b2: 5 });
    is(out.length, 0);

    // Frame [6, 7): emits freq.set(6) and NOW looks ahead to freq.linear(8)
    out.length = 0;
    events.release();
    sequencer.push({ b1: 6, b2: 7 });
    equals(out.map((e) => [e.beat, e.param, e.curve, e.value]), [
        [6, 'frequency', 'set',    400],
        [8, 'frequency', 'linear', 2000]
    ]);
});

Deno.test('Sequencer clamps ramp lookahead to child duration and queued seek cuts, and picks up live edits', () => {
    const seq = Sequence.from({
        events: [
            [0, 'sequence', 1, 1, 4]
        ],
        sequences: [
            {
                id: 1,
                events: [
                    [0, 'control', 'frequency.set',         320],
                    [2, 'control', 'frequency.exponential', 1800],
                    [4, 'control', 'frequency.exponential', 380],
                    [6, 'control', 'frequency.exponential', 2200]
                ]
            }
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 0);
    const out       = collect(sequencer, events);

    sequencer.start(0);

    // Frame [0, 1): child looks ahead to beat 2
    events.release();
    sequencer.push({ b1: 0, b2: 1 });
    equals(out.map((e) => [e.beat, e.param, e.curve, e.value]), [
        [0, 'frequency', 'set',         320],
        [2, 'frequency', 'exponential', 1800]
    ]);

    // Live edit beat-2 ramp value from 1800 -> 2400: next frame [1, 1.5) re-emits updated value
    out.length = 0;
    const childSeq = seq.get(1);
    childSeq.events[1][3] = 2400;
    events.release();
    sequencer.push({ b1: 1, b2: 1.5 });
    equals(out.map((e) => [e.beat, e.param, e.curve, e.value]), [
        [2, 'frequency', 'exponential', 2400]
    ]);

    // Frame [2, 3): skips beat 2 and looks ahead to bar-ending beat 4 (<= stopBeat 4), NOT beat 6 (> 4)!
    out.length = 0;
    events.release();
    sequencer.push({ b1: 2, b2: 3 });
    equals(out.map((e) => [e.beat, e.param, e.curve, e.value]), [
        [4, 'frequency', 'exponential', 380]
    ]);

    // Queued loop seek at beat 4 inside frame [3.5, 4.5): pre-cut stays clamped to 4, post-cut restarts at 4
    out.length = 0;
    sequencer.seek(4, 0);
    events.release();
    sequencer.push({ b1: 3.5, b2: 4.5 });
    equals(out.map((e) => [e.beat, e.param, e.curve, e.value]), [
        [4, 'frequency', 'set',         320],
        [6, 'frequency', 'exponential', 2400]
    ]);
});

Deno.test('Sequencer chases flat, linear, exponential, target, and hold control values on mid-sequence start/seek', () => {
    const seq = Sequence.from({
        events: [
            [0, 'control', 'frequency.set',         320],
            [2, 'control', 'frequency.exponential', 1800],
            [4, 'control', 'frequency.exponential', 380],
            [6, 'control', 'frequency.exponential', 2200],
            [0, 'control', 'gain.set',              0],
            [1, 'control', 'gain.target',           1, 0.5],
            [4, 'control', 'gain.set',              0.5],
            [0, 'control', 'Q.set',                 2],
            [1, 'control', 'Q.target',              10, 1],
            [2, 'control', 'Q.hold'],
            [0, 'control', 'pan.set',               -1],
            [4, 'control', 'pan.linear',            1]
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 1);
    const out       = collect(sequencer, events);

    // 1. Cold start mid-ramp at beat 3:
    //    - frequency mid-exponential (2..4: 1800->380) -> set(sqrt(1800*380)) + lookahead exp(380) at 4
    //    - gain mid-target (1..: 0->1, tau=0.5) -> set(1 - e^-4) + target(1, 0.5)
    //    - Q after hold at beat 2 (1..2: 2->10, tau=1) -> set(10 - 8*e^-1) (no trailing target!)
    //    - pan mid-linear (0..4: -1->1) -> set(0.5) + lookahead linear(1) at 4
    sequencer.start(10, 3);
    events.release();
    sequencer.push({ b1: 10, b2: 10.5 });

    const byKey = (p, c) => out.find((e) => e.param === p && e.curve === c);
    approx(byKey('frequency', 'set').value, 1800 * Math.pow(380 / 1800, 0.5), 1e-3);
    is(byKey('frequency', 'set').beat, 10);
    is(byKey('frequency', 'exponential').beat, 11);
    is(byKey('frequency', 'exponential').value, 380);

    approx(byKey('gain', 'set').value, 1 - Math.exp(-4), 1e-4);
    is(byKey('gain', 'target').beat, 10);
    is(byKey('gain', 'target').value, 1);
    approx(byKey('gain', 'target').duration, 0.5, 1e-6);

    approx(byKey('Q', 'set').value, 10 - 8 * Math.exp(-1), 1e-4);
    is(byKey('Q', 'target'), undefined);

    approx(byKey('pan', 'set').value, 0.5, 1e-5);
    is(byKey('pan', 'linear').beat, 11);
    is(byKey('pan', 'linear').value, 1);

    // 2. Cold start landing right on beat 4 (freq.exp(380), gain.set(0.5), pan.linear(1)):
    //    - frequency chases set(380), skips redundant exp(380), looks ahead to exp(2200) at +2
    //    - gain already has explicit set(0.5) at beat 4 -> emitted once (no duplicate chase set)
    //    - pan chases set(1) and skips redundant linear(1)
    out.length = 0;
    const seq2 = new Sequencer(transport, ids, events, seq, 1);
    const out2 = collect(seq2, events);
    seq2.start(20, 4);
    events.release();
    seq2.push({ b1: 20, b2: 20.5 });

    equals(out2.filter((e) => e.param === 'frequency').map((e) => [e.beat, e.curve, Math.round(e.value)]), [
        [20, 'set',         380],
        [22, 'exponential', 2200]
    ]);
    equals(out2.filter((e) => e.param === 'gain').map((e) => [e.beat, e.curve, e.value]), [
        [20, 'set', 0.5]
    ]);
    equals(out2.filter((e) => e.param === 'pan').map((e) => [e.beat, e.curve, e.value]), [
        [20, 'set', 1]
    ]);

    // 3. Cold start flat after all ramps (beat 7) -> holds frequency=2200, gain=0.5, pan=1
    const seq3 = new Sequencer(transport, ids, events, seq, 1);
    const out3 = collect(seq3, events);
    seq3.start(30, 7);
    events.release();
    seq3.push({ b1: 30, b2: 30.5 });
    is(out3.find((e) => e.param === 'frequency').value, 2200);
    is(out3.find((e) => e.param === 'gain').value, 0.5);
    is(out3.find((e) => e.param === 'pan').value, 1);
});

Deno.test('Sequencer holds only params with future scheduled automation on seek (never on stop), including past-read ramps, sets, and targets', () => {
    const seq = Sequence.from({
        events: [
            [0, 'sequence', 1, 1, 8]
        ],
        sequences: [
            {
                id: 1,
                events: [
                    [0, 'control', 'gain.set',              0.75],
                    [0, 'control', 'frequency.set',         320],
                    [2, 'control', 'frequency.exponential', 1800],
                    [4, 'control', 'frequency.exponential', 380],
                    [6, 'control', 'frequency.exponential', 2200]
                ]
            }
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(transport, ids, events, seq, 0);
    const out       = collect(sequencer, events);

    // 1. Frame [0, 1): schedules gain.set(0.75), freq.set(320), and lookahead freq.exp(1800) at beat 2
    sequencer.start(0);
    events.release();
    sequencer.push({ b1: 0, b2: 1 });
    equals(out.map((e) => [e.beat, e.param, e.curve, e.value]), [
        [0, 'gain',      'set',         0.75],
        [0, 'frequency', 'set',         320],
        [2, 'frequency', 'exponential', 1800]
    ]);

    // 2. Queued seek at beat 1.5 -> beat 4 inside frame [1, 2):
    //    holds ONLY frequency (NOT gain!), chases gain.set(0.75) & freq.set(380), and looks ahead to freq.exp(2200) at 3.5!
    out.length = 0;
    sequencer.seek(1.5, 4);
    events.release();
    sequencer.push({ b1: 1, b2: 2 });
    equals(out.map((e) => [e.beat, e.param, e.curve, Math.round(e.value * 100) / 100]), [
        [1.5, 'frequency', 'hold',        0],
        [1.5, 'frequency', 'set',         380],
        [1.5, 'gain',      'set',         0.75],
        [3.5, 'frequency', 'exponential', 2200]
    ]);

    // 3. Stop at beat 2.5 (while freq.exp(2200) at 3.5 is in flight): must NOT emit hold!
    out.length = 0;
    sequencer.stop(2.5);
    events.release();
    sequencer.push({ b1: 2, b2: 3 });
    is(out.length, 0);

    // 4. Live lookahead case: frame already read past ramp's beat (clearing #ramps) AND read a future set & target
    const ctx = { currentTime: 0.900 };
    const liveTransport = {
        context: ctx,
        status:  'running',
        frames:  { currentTime: 0 },
        timeAtBeat:    (b) => b * 0.5,
        beatAtTime:    (t) => t * 2,
        timeAtDomTime: ()  => ctx.currentTime
    };
    const seq2 = Sequence.from({
        events: [
            [0,   'control', 'pan.set',               0.5],     // elapsed before cut -> must NOT hold
            [0,   'control', 'frequency.set',         320],
            [0.5, 'control', 'Q.target',              10, 0.5], // tail extends past cut (0.25 + 0.25*t60 = ~1.98s)
            [2.0, 'control', 'frequency.exponential', 1800],    // beat 2.0 read inside [1.5, 2.5) (clears #ramps!)
            [2.2, 'control', 'gain.set',              0.25]     // future set inside lookahead (t=1.1s > cut 0.9s)
        ]
    });
    const seqLive = new Sequencer(liveTransport, ids, events, seq2, 1);
    const out2    = collect(seqLive, events);

    seqLive.start(0);
    events.release();
    seqLive.push({ b1: 0, b2: 1.5 });
    liveTransport.frames.currentTime = 0.75;
    events.release();
    seqLive.push({ b1: 1.5, b2: 2.5 });
    liveTransport.frames.currentTime = 1.25;

    // Immediate seek at beat 1.8 (t=0.9s): frequency (t=1.0s), Q target (~1.98s), and gain (t=1.1s) ALL receive hold; pan does NOT!
    out2.length = 0;
    seqLive.seek(1.8, 0);
    const holds = out2.filter((e) => e.curve === 'hold').map((e) => [Math.round(e.beat * 1000) / 1000, e.param]);
    equals(holds, [
        [0.9, 'Q'],
        [0.9, 'frequency'],
        [0.9, 'gain']
    ]);
    // Every hold is emitted BEFORE the post-cut sets at t=0.9s
    const firstSetIdx = out2.findIndex((e) => e.curve === 'set');
    const lastHoldIdx = out2.findLastIndex((e) => e.curve === 'hold');
    is(lastHoldIdx < firstSetIdx, true);

    // 5. Stop at 1.9 (t=0.95s) emits NO hold, then immediate cold start at 1.95 (t=0.975s) holds lingering future controls!
    out2.length = 0;
    seqLive.stop(1.9);
    is(out2.filter((e) => e.curve === 'hold').length, 0);

    out2.length = 0;
    seqLive.start(1.95, 0);
    const restartHolds = out2.filter((e) => e.curve === 'hold').map((e) => e.param);
    is(restartHolds.includes('frequency'), true);
    is(restartHolds.includes('Q'), true);
});

Deno.test('polyfillCancelAndHold() emulates W3C cancelAndHoldAtTime across linear, exponential, target, curve, and set', () => {
    class MockAudioParam {
        constructor(value = 0) {
            this.value = value;
            this.calls = [];
        }
        setValueAtTime(v, t)                { this.calls.push(['set', v, t]); return this; }
        linearRampToValueAtTime(v, t)       { this.calls.push(['linear', v, t]); return this; }
        exponentialRampToValueAtTime(v, t)  { this.calls.push(['exponential', v, t]); return this; }
        setTargetAtTime(v, t, d)            { this.calls.push(['target', v, t, d]); return this; }
        setValueCurveAtTime(vals, t, d)     { this.calls.push(['curve', Array.from(vals), t, d]); return this; }
        cancelScheduledValues(t)            { this.calls.push(['cancel', t]); return this; }
    }
    polyfillCancelAndHold(MockAudioParam.prototype);

    // 1. Mid-linear ramp (0 -> 10 over 0..2s, hold at 1s -> linearRamp(5, 1))
    const p1 = new MockAudioParam(0);
    p1.setValueAtTime(0, 0).linearRampToValueAtTime(10, 2);
    p1.calls.length = 0;
    is(p1.cancelAndHoldAtTime(1), p1);
    equals(p1.calls, [
        ['cancel', 1],
        ['linear', 5, 1]
    ]);

    // 2. Mid-exponential ramp (100 -> 400 over 0..2s, hold at 1s -> exponentialRamp(200, 1))
    const p2 = new MockAudioParam(100);
    p2.setValueAtTime(100, 0).exponentialRampToValueAtTime(400, 2);
    p2.calls.length = 0;
    p2.cancelAndHoldAtTime(1);
    is(p2.calls.length, 2);
    equals(p2.calls[0], ['cancel', 1]);
    is(p2.calls[1][0], 'exponential');
    approx(p2.calls[1][1], 200, 1e-6);
    is(p2.calls[1][2], 1);

    // 3. Mid-setTargetAtTime (0 -> target 1 at t=1s, tau=0.5s, hold at 2s -> set(1 - e^-2, 2))
    const p3 = new MockAudioParam(0);
    p3.setValueAtTime(0, 0).setTargetAtTime(1, 1, 0.5);
    p3.calls.length = 0;
    p3.cancelAndHoldAtTime(2);
    is(p3.calls.length, 2);
    equals(p3.calls[0], ['cancel', 2]);
    is(p3.calls[1][0], 'set');
    approx(p3.calls[1][1], 1 - Math.exp(-2), 1e-6);
    is(p3.calls[1][2], 2);

    // 4. Mid-setValueCurveAtTime ([0, 10, 20] over 1..3s, hold at 1.5s -> set(5, 1.5))
    const p4 = new MockAudioParam(0);
    p4.setValueCurveAtTime(new Float32Array([0, 10, 20]), 1, 2);
    p4.calls.length = 0;
    p4.cancelAndHoldAtTime(1.5);
    is(p4.calls.length, 2);
    equals(p4.calls[0], ['cancel', 1.5]);
    is(p4.calls[1][0], 'set');
    approx(p4.calls[1][1], 5, 1e-6);
    is(p4.calls[1][2], 1.5);

    // 5. Explicit set right at cancelTime preserves that value; cancelScheduledValues clears shadow
    const p5 = new MockAudioParam(0);
    p5.setValueAtTime(42, 1).setValueAtTime(99, 2);
    p5.calls.length = 0;
    p5.cancelAndHoldAtTime(1);
    equals(p5.calls, [
        ['cancel', 1],
        ['set', 42, 1]
    ]);

    p5.linearRampToValueAtTime(100, 3);
    p5.cancelScheduledValues(2);
    p5.calls.length = 0;
    p5.cancelAndHoldAtTime(2.5);
    equals(p5.calls, [
        ['cancel', 2.5]
    ]);
});

Deno.test('Sequencer.seek() mid-frame backfills immediately even before Frames.currentTime advances to frame.t2', () => {
    // 120 BPM live transport where Frames.currentTime still holds frame.t1 while post-sequencer listeners run
    const ctx = { currentTime: 3.8 };
    const liveTransport = {
        context: ctx,
        status:  'running',
        frames:  { currentTime: 3.8 }, // beat 7.6 (start of frame [7.6, 8.25))
        timeAtBeat:    (b) => b * 0.5,
        beatAtTime:    (t) => t * 2,
        timeAtDomTime: ()  => ctx.currentTime
    };

    const seq = Sequence.from({
        events: [
            [0,   'note', 'C4', 0.5, 0.5],
            [7.5, 'note', 'G4', 0.5, 0.4]
        ]
    });

    const ids       = new NoteIdentifier();
    const events    = new Events();
    const sequencer = new Sequencer(liveTransport, ids, events, seq, 1);
    const out       = collect(sequencer);

    // Push straddling frame [7.6, 8.25) while frames.currentTime is still at 3.8s (beat 7.6)
    sequencer.start(0);
    sequencer.push({ b1: 7.6, b2: 8.25 });
    out.length = 0;

    // Post-sequencer frame listener calls seek(8.0, 0) BEFORE Frames updates frames.currentTime = 4.125s!
    // Must backfill [8.0, 8.25) immediately -> C4 starts right on beat 8.0 (t=4.0s) with zero pause!
    sequencer.seek(8.0, 0);
    equals(out.map((e) => [e.type, e.beat, e.pitch]), [
        ['start', 4.0, 60]
    ]);
});
