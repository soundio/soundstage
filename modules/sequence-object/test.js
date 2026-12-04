
import {
    assertEquals as equals,
    assertStrictEquals as is
} from 'jsr:@std/assert@1';

import Stream         from 'fn/stream/stream.js';
import Sequence       from 'sequence/modules/sequence.js';
import { TYPES }      from 'sequence/modules/event/types.js';
import StageObject    from '../stage-object.js';
import Distributor    from '../distributor.js';
import SequenceObject from '../sequence-object.js';


// Minimal Transport mock supporting start/stop, beat/time conversion, and synchronous frame pushes
function mockTransport(rate = 2) {
    const context = { currentTime: 0 };
    const frames  = new Stream();
    let status    = 'idle';
    let startTime = undefined;
    let startBeat = 0;

    frames.currentTime = 0;

    const transport = {
        context,
        frames,
        get status() {
            if (status === 'idle') return 'idle';
            return context.currentTime < startTime ? 'cued' : 'running';
        },
        get beat() {
            return transport.beatAtTime(context.currentTime);
        },
        set beat(b) {
            startBeat = b;
        },
        beatAtTime(time) {
            if (status === 'idle') return startBeat;
            return startBeat + (time - startTime) * rate;
        },
        timeAtBeat(beat) {
            if (status === 'idle') return context.currentTime;
            return startTime + (beat - startBeat) / rate;
        },
        rateAtTime() {
            return rate;
        },
        start(time = context.currentTime) {
            status    = 'running';
            startTime = time;
            frames.currentTime = time;
            // Push initial synchronous frame just like Times -> Frames does on real Transport
            transport.pushFrame(time, time + 0.5);
            return transport;
        },
        stop(time = context.currentTime) {
            startBeat = transport.beatAtTime(time);
            status    = 'idle';
            return transport;
        },
        pushFrame(t1, t2) {
            const b1 = transport.beatAtTime(t1);
            const b2 = transport.beatAtTime(t2);
            Stream.push(frames, { t1, t2, b1, b2 });
            frames.currentTime = t2;
        }
    };

    return transport;
}


Deno.test('SequenceObject is both instanceof Sequence and instanceof StageObject, with clean toJSON()', () => {
    const transport = mockTransport(2);
    const seqObj = new SequenceObject(transport, {
        events: [
            [0, 'note', 'C4', 0.5, 1]
        ],
        sequences: [
            { id: 1, events: [[0, 'note', 'E4', 0.5, 0.5]] }
        ]
    });

    // Prototype chain and StageObject private brand check
    is(seqObj instanceof Sequence, true);
    is(seqObj instanceof SequenceObject, true);
    is(seqObj instanceof StageObject, true);
    is(seqObj.type, 'sequence-object');
    is(seqObj[0] instanceof Stream, true);
    is(seqObj[0].object, seqObj);
    is(seqObj[0].io, 0);
    is('0' in seqObj.toJSON(), false);

    // Sequence API works directly on SequenceObject
    seqObj.createEvent(2, 'note', 'G4', 0.5, 0.5);
    is(seqObj.events.length, 2);
    is(seqObj.getSequence(1).events.length, 1);

    // toJSON() serializes nested Sequence events and child sequences as arrays (not mangled objects)
    const json = seqObj.toJSON();
    is(json.type, 'sequence-object');
    is(Array.isArray(json.events), true);
    is(json.events.length, 2);
    equals(json.events[0], [0, TYPES.note, 60, 0.5, 1]);
    equals(json.events[1], [2, TYPES.note, 67, 0.5, 0.5]);
    is(json.sequences.length, 1);
    equals(json.sequences[0].events[0], [0, TYPES.note, 64, 0.5, 0.5]);

    seqObj.destroy();
});

Deno.test('SequenceObject auto-starts idle transport, saves stop beat, and resumes without stopping transport', () => {
    const transport = mockTransport(2); // 120 BPM: 2 beats/sec
    const log       = [];

    class Synth extends StageObject {
        #voices = new Map();

        constructor(t) { super(t, undefined, 0); }

        start(time, pitch, gain, offset, id) {
            log.push(offset ? ['start', time, pitch, gain, offset] : ['start', time, pitch, gain]);
            this.#voices.set(id, pitch);
        }

        stop(stopTime, pitch, gain, id) {
            const p = id ? this.#voices.get(id) : pitch;
            if (p === undefined) return;
            log.push(['stop', stopTime, p]);
            if (id) this.#voices.delete(id);
        }
    }

    const synth  = new Synth(transport);
    synth.id     = 1;
    const seqObj = new SequenceObject(transport, {
        events: [
            [0, 'sequence', 1, 1, 8]
        ],
        sequences: [
            {
                id: 1,
                events: [
                    [0, 'note', 'C4', 0.5, 4],   // beats 0..4
                    [2, 'note', 'E4', 0.5, 1]    // beats 2..3
                ]
            }
        ]
    });

    const distributor = new Distributor([synth]);
    seqObj[0].pipe(distributor);

    // Starts idle, then start() auto-starts transport and emits first frame [0, 0.5s) -> beats [0, 1)
    is(seqObj.status, 'idle');
    is(transport.status, 'idle');
    seqObj.start();
    is(transport.status, 'running');
    is(seqObj.status, 'running');
    equals(log, [
        ['start', 0, 60, 0.5]
    ]);

    // Advance to t=0.5s (beat 1.0) and stop seqObj: flushes C4 stop, saves stop beat 1, leaves transport running!
    transport.context.currentTime = 0.5;
    seqObj.stop();
    is(seqObj.status, 'idle');
    is(seqObj.beat, 1);
    is(transport.status, 'running');
    equals(log, [
        ['start', 0,   60, 0.5],
        ['stop',  0.5, 60]
    ]);

    // Transport continues to t=2.0s (transport beat 4.0) while seqObj stays idle
    log.length = 0;
    transport.context.currentTime = 2.0;
    transport.pushFrame(0.5, 2.0);
    is(log.length, 0);

    // Resume seqObj at t=2.0s (no beat arg -> resumes from saved beat 1!):
    // chases spanning C4 (offset 0.5s since onset was 1 beat earlier) and schedules E4 at beat 2 (t=2.5s)
    seqObj.start(2.0);
    is(seqObj.status, 'running');
    transport.pushFrame(2.0, 2.75); // transport beats [4.0, 5.5) -> sequence beats [1.0, 2.5)
    equals(log, [
        ['start', 2.0, 60, 0.5, 0.5],
        ['start', 2.5, 64, 0.5]
    ]);

    // Destroy detaches from transport.frames and stops active voices
    seqObj.destroy();
    is(seqObj[0].status, 'done');
});

Deno.test('SequenceObject joins an already-running transport at beat 16 and isolates buffers across siblings', () => {
    const transport = mockTransport(2); // 2 beats/sec

    // Transport already running independently (e.g. started by a Looper) and reaches beat 16 at t=8.0s
    transport.start(0);
    transport.context.currentTime = 8.0;
    transport.pushFrame(0.5, 8.0);
    is(transport.beat, 16);

    const a = new SequenceObject(transport, { events: [[0, 'note', 'C4', 0.5, 1]] });
    const b = new SequenceObject(transport, { events: [[0, 'note', 'G4', 0.5, 1]] });

    const seenA = [];
    const seenB = [];
    a[0].each((ev) => seenA.push([ev.type, ev[0], ev[2]]));
    b[0].each((ev) => seenB.push([ev.type, ev[0], ev[2]]));

    // Trigger both at t=8.0s (transport beat 16): both start from their own beat 0 at t=8.0s!
    a.start(8.0);
    b.start(8.0);
    transport.pushFrame(8.0, 9.0); // transport beats [16, 18) -> local beats [0, 2)

    equals(seenA, [
        ['start', 8.0, 60],
        ['stop',  8.5, 60]
    ]);
    equals(seenB, [
        ['start', 8.0, 67],
        ['stop',  8.5, 67]
    ]);

    // Seek while idle updates cue point for next start
    a.stop(9.0);
    a.seek(9.0, 0.5);
    is(a.beat, 0.5);

    a.destroy();
    b.destroy();
});
