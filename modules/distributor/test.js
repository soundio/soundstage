
import {
    assertEquals as equals,
    assertStrictEquals as is,
    assertThrows as throws
} from 'jsr:@std/assert@1';

import { Consumer } from 'fn/stream/stream.js';
import Sequence     from 'sequence/modules/sequence.js';
import Events         from '../events.js';
import NoteIdentifier from '../events/note-identifier.js';
import Sequencer    from '../sequencer.js';
import Distributor  from '../distributor.js';


const transport = {
    timeAtBeat: (beat) => beat,
    rateAtTime: () => 1
};


function mockTarget(id, events) {
    const received = [];
    const input = new Consumer();
    input.push = (index) => {
        const ev = events.at(index);
        received.push([ev.constructor.name, ev.beat, ev.target, ev.number, ev.id]);
        ev.release();
    };

    let inputCalls = 0;
    return {
        id,
        received,
        get inputCalls() { return inputCalls; },
        input(n = 0) {
            if (n === 0) inputCalls++;
            return n === 0 ? input : null;
        },
        destroy() {
            input.stop();
        }
    };
}


Deno.test('Distributor() requires an Events buffer', () => {
    throws(() => new Distributor(), Error);
    throws(() => new Distributor({}, []), Error);
});

Deno.test('Distributor routes Sequencer events by u16 target to stage (0) and objects', () => {
    const ids     = new NoteIdentifier();
    const events  = new Events();
    const stage   = mockTarget(0, events);
    const synth1  = mockTarget(1, events);
    const synth2  = mockTarget(2, events);
    const objects = [synth1, synth2];

    const seq = Sequence.from({
        events: [
            [0,   'note',     'C4', 0.5, 0.5],  // target 0 -> stage
            [0,   'sequence', 1, 1, 2],         // target 1 -> synth1
            [0.5, 'sequence', 2, 2, 2]          // target 2 -> synth2
        ],
        sequences: [
            { id: 1, events: [[0, 'note', 'E4', 0.5, 0.5], [1, 'note', 'F4', 0.5, 0.5]] },
            { id: 2, events: [[0, 'note', 'G4', 0.5, 0.5]] }
        ]
    });

    const distributor = new Distributor(events, objects, stage);
    const sequencer   = new Sequencer(transport, ids, events, seq, 0);
    sequencer.pipe(distributor);
    sequencer.start(0);

    for (let b = 0; b < 2; b++) {
        events.release();
        sequencer.push({ b1: b, b2: b + 1 });
    }

    equals(stage.received, [
        ['StartEvent', 0,   0, 60, 1],
        ['StopEvent',  0.5, 0, 60, 1]
    ]);
    equals(synth1.received, [
        ['StartEvent', 0,   1, 64, 1],
        ['StopEvent',  0.5, 1, 64, 1],
        ['StartEvent', 1,   1, 65, 2],
        ['StopEvent',  1.5, 1, 65, 2]
    ]);
    equals(synth2.received, [
        ['StartEvent', 0.5, 2, 67, 1],
        ['StopEvent',  1.0, 2, 67, 1]
    ]);

    // Lazy cache: .input(0) was resolved once per target, not once per event
    is(stage.inputCalls, 1);
    is(synth1.inputCalls, 1);
    is(synth2.inputCalls, 1);
});

Deno.test('Distributor self-invalidates destroyed targets and resolves recycled IDs', () => {
    const events  = new Events();
    const objects = [];
    const oldObj  = mockTarget(3, events);
    objects.push(oldObj);

    const distributor = new Distributor(events, objects);

    // First event resolves and caches oldObj
    distributor.push(events.writeStart(0, 3, 60, 0.5, 0, 1));
    is(oldObj.received.length, 1);

    // Destroy oldObj (marks input status = 'done') and remove from objects
    oldObj.destroy();
    objects.length = 0;

    // Event for dead target is dropped cleanly (never pushed to oldObj)
    distributor.push(events.writeStart(1, 3, 62, 0.5, 0, 2));
    is(oldObj.received.length, 1);

    // New object created with recycled ID 3 is picked up automatically
    const newObj = mockTarget(3, events);
    objects.push(newObj);

    distributor.push(events.writeStart(2, 3, 64, 0.5, 0, 3));
    is(oldObj.received.length, 1);
    equals(newObj.received, [
        ['StartEvent', 2, 3, 64, 3]
    ]);
});

Deno.test('Distributor extends hot Consumer and survives upstream Sequencer.stop()', () => {
    const ids     = new NoteIdentifier();
    const events  = new Events();
    const target1 = mockTarget(1, events);
    const objects = [target1];

    const distributor = new Distributor(events, objects);
    is(distributor instanceof Consumer, true);
    is(distributor.pipe, undefined);

    const seqA = new Sequencer(transport, ids, events, Sequence.from({ events: [[0, 'note', 'C4', 0.5, 1]] }), 1);
    const seqB = new Sequencer(transport, ids, events, Sequence.from({ events: [[0, 'note', 'G4', 0.5, 1]] }), 1);

    seqA.pipe(distributor);
    seqA.start(0);
    seqA.push({ b1: 0, b2: 0.5 });

    // Permanently stop seqA -> distributor must stay alive!
    seqA.stop();
    is(seqA.status, 'done');
    is(distributor.status, undefined);

    // seqB can still pipe into distributor and deliver to target1
    events.release();
    seqB.pipe(distributor);
    seqB.start(0);
    seqB.push({ b1: 0, b2: 0.5 });

    equals(target1.received, [
        ['StartEvent', 0,   1, 60, 1],
        ['StopEvent',  0.5, 1, 60, 1],
        ['StartEvent', 0,   1, 67, 2]
    ]);
});

Deno.test('Distributor guards against self-recursion when stage.input(0) === distributor', () => {
    const events = new Events();
    const stage  = { input() { return distributor; } };
    const distributor = new Distributor(events, [], stage);

    // Must not stack overflow when target === 0
    distributor.push(events.writeStart(0, 0, 60, 0.5, 0, 1));
    is(distributor.status, undefined);
});
