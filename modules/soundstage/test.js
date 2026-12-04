
import {
    assertAlmostEquals as approx,
    assertEquals as equals,
    assertStrictEquals as is,
    assertThrows as throws
} from 'jsr:@std/assert@1';

import Stream         from 'fn/stream/stream.js';
import Sequence       from 'sequence/modules/sequence.js';
import { TYPES }      from 'sequence/modules/event/types.js';
import StageObject    from '../stage-object.js';
import AudioObject    from '../audio-object.js';
import SequenceObject from '../sequence-object.js';
import Soundstage     from '../soundstage.js';


function mockGainNode(label) {
    const connected = [];
    const calls     = [];
    return {
        label,
        connected,
        channelCount: 2,
        channelCountMode: 'max',
        channelInterpretation: 'speakers',
        gain: {
            value: 1,
            calls,
            setValueAtTime(v, t) { this.value = v; calls.push(['set', v, t]); }
        },
        connect(target, outIdx, inIdx) {
            connected.push([target.label, outIdx, inIdx]);
        },
        disconnect() {}
    };
}

function mockTransport(rate = 2) {
    let gainCount   = 0;
    const destination = { label: 'destination' };
    const context = {
        currentTime: 0,
        destination,
        createGain() {
            return mockGainNode('stage-bus-' + (++gainCount));
        }
    };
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

function mockAudioNode(label) {
    const connected = [];
    return {
        label,
        connected,
        connect(target, outIdx, inIdx) {
            connected.push([target.label, outIdx, inIdx]);
        },
        disconnect() {}
    };
}


// Register test stage object types
class TestStageSynth extends AudioObject {
    #node;
    #log;
    #voices = new Map();

    constructor(transport, data = {}) {
        super(transport, data, 0);
        this.#node = mockAudioNode('synth');
        this.#log  = [];
    }

    get log() { return this.#log; }

    get(name) {
        return name === 'output' ? this.#node : undefined;
    }

    start(time, pitch, gain, offset, id) {
        this.#log.push(['start', time, pitch, gain]);
        this.#voices.set(id, { pitch, releaseTime: undefined });
    }

    stop(stopTime, pitch, gain, id) {
        const voice = id ? this.#voices.get(id) : null;
        if (id && !voice) return;
        // Ignore late stop after an earlier scheduled stop (allow earlier cut)
        if (voice && voice.releaseTime !== undefined && stopTime >= voice.releaseTime) return;
        if (voice) voice.releaseTime = stopTime;
        this.#log.push(['stop', stopTime, voice ? voice.pitch : pitch]);
    }
}

class TestStageEffect extends AudioObject {
    #node;

    constructor(transport, data = {}) {
        super(transport, data, 1);
        this.#node = mockAudioNode('effect');
    }

    get(name) {
        return name === 'input' || name === 'output' ? this.#node : undefined;
    }
}

Soundstage.register(TestStageSynth, TestStageEffect);


Deno.test('Soundstage.from() constructs objects, pipes, connections, routes events via Distributor, and serialises toJSON()', () => {
    const transport = mockTransport(2); // 120 BPM: 2 beats/sec

    const stage = Soundstage.from({
        name: 'Demo Stage',
        gain: 0.9,
        objects: [
            { id: 1, type: 'test-stage-synth',  gain: 0.75 },
            { id: 2, type: 'test-stage-effect', mix: 0.5 }
        ],
        pipes: [
            1, 'monitor', 2, 'default',
            2, 0,         0, 'default'
        ],
        connections: [
            0, 0, 2, 0,
            1, 0, 2, 0,
            2, 0, 0, 0
        ],
        events: [
            [0, 'control',  'gain.set', 0.5],
            [0, 'sequence', 1, 1, 4]
        ],
        sequences: [
            {
                id: 1,
                events: [
                    [0, 'note', 'C4', 0.5, 1.5],
                    [1, 'note', 'E4', 0.5, 0.5]
                ]
            }
        ]
    }, transport);

    // Inheritance: Soundstage -> SequenceObject -> Sequence, plus StageObject brand check
    is(stage instanceof Soundstage, true);
    is(stage instanceof SequenceObject, true);
    is(stage instanceof Sequence, true);
    is(stage instanceof StageObject, true);
    is(stage.type, 'soundstage');
    is(stage.name, 'Demo Stage');

    // Stage has no own .id (leaving it free for an outer stage to assign),
    // yet is always addressed locally as virtual id 0
    is('id' in stage, false);
    is(stage.getObject(0), stage);
    is(stage.gain.value, 0.9);
    is(stage.get('output').channelCountMode, 'max');
    is(stage.get('input').channelCountMode, 'max');
    equals(stage.get('output').connected, [['destination', undefined, undefined]]);
    equals(stage.get('input').connected, [['effect', 0, 0]]);

    // Explicit object/sequence API works without method collisions
    const synth  = stage.getObject(1);
    const effect = stage.getObject(2);
    is(synth.gain, 0.75);
    is(effect.mix, 0.5);
    is(stage.getSequence(1).events.length, 2);
    equals(synth.get('output').connected, [['effect', 0, 0]]);
    equals(effect.get('output').connected, [['stage-bus-1', 0, 0]]);

    // Starting stage routes target 0 control -> stage.gain and target 1 note -> synth#1
    stage.start();
    equals(stage.gain.calls, [
        ['set', 0.5, 0]
    ]);
    equals(synth.log, [
        ['start', 0, 60, 0.5]
    ]);

    // Frame [0.5s, 1.0s) -> beats [1, 2): E4 starts at 0.5s, stops at 0.75s, C4 stops at 0.75s
    transport.pushFrame(0.5, 1.0);
    equals(synth.log, [
        ['start', 0,    60, 0.5],
        ['start', 0.5,  64, 0.5],
        ['stop',  0.75, 60],
        ['stop',  0.75, 64]
    ]);

    // toJSON() emits version, pipes (including -> 0), connections (including 0 -> and -> 0), objects, events, and sequences
    const json = stage.toJSON();
    is(json.version, '0.1');
    is(json.type, 'soundstage');
    is(json.name, 'Demo Stage');
    is('id' in json, false);
    is(json.gain, 0.5);
    equals(json.pipes, [2, 0, 0, 0, 1, 'monitor', 2, 0]);
    equals(json.connections, [0, 0, 2, 0, 1, 0, 2, 0, 2, 0, 0, 0]);
    is(json.objects.length, 2);
    is(json.objects[0].id, 1);
    is(json.objects[0].type, 'test-stage-synth');
    is(json.events.length, 2);
    is(json.sequences.length, 1);

    // Assigning an external id (as an outer stage would) must not break local 0 addressing in toJSON()
    Object.defineProperty(stage, 'id', { value: 7, enumerable: true });
    is(stage.getObject(0), stage);
    equals(stage.toJSON().pipes, [2, 0, 0, 0, 1, 'monitor', 2, 0]);
    equals(stage.toJSON().connections, [0, 0, 2, 0, 1, 0, 2, 0, 2, 0, 0, 0]);

    // Explicit creation guards
    throws(() => stage.createObject('does-not-exist'), Error);
    throws(() => stage.createPipe(999, 0, 1, 0), Error);
    throws(() => stage.createPipe(1, 'chords', 2, 0), Error);
    throws(() => stage.createConnection(999, 0, 2, 0), Error);

    // Destroy tears down sequencer, distributor, transport, buses, and child objects
    stage.destroy();
    is(transport.status, 'idle');
    is(synth.status, 'done');
});

Deno.test('new Soundstage(contextOrTransport, data) accepts data object directly as second parameter', () => {
    const transport = mockTransport(2);
    const stage     = new Soundstage(transport, {
        name: 'Direct Stage',
        gain: 0.75,
        objects: [
            { id: 1, type: 'test-stage-synth', gain: 0.5 }
        ],
        connections: [1, 0, 0, 0]
    });

    is(stage.name, 'Direct Stage');
    is(stage.gain.value, 0.75);
    is(stage.getObject(1).gain, 0.5);
    equals(stage.getObject(1).get('output').connected, [['stage-bus-1', 0, 0]]);
    stage.destroy();
});

Deno.test('Soundstage.timeAtDomTime() and .domTimeAtTime() convert between DOM and AudioContext timestamps', () => {
    const transport = mockTransport(2);
    // Attach getOutputTimestamp() to mock context at t = 10s / performanceTime = 5000ms
    transport.context.currentTime = 10.02;
    transport.context.getOutputTimestamp = () => ({
        contextTime:     10,
        performanceTime: 5000
    });

    const stage = new Soundstage(transport);

    approx(stage.timeAtDomTime(5005), 10.005, 1e-9);
    approx(stage.domTimeAtTime(10.005), 5005, 1e-9);
    approx(stage.domTimeAtTime(stage.timeAtDomTime(5017)), 5017, 1e-9);
    stage.destroy();
});

Deno.test('Soundstage.stop() flushes both playing and lookahead-cued child notes and halts future frames', () => {
    const transport = mockTransport(2); // 2 beats/sec -> initial frame [0, 0.5s) covers beats [0, 1)
    const stage = new Soundstage(transport, {
        objects: [
            { id: 1, type: 'test-stage-synth' }
        ],
        events: [
            [0, 'sequence', 1, 1, 8]
        ],
        sequences: [
            {
                id: 1,
                events: [
                    [0,   'note', 'C4', 0.75, 1.5], // starts 0.00s, ends 0.75s (active at 0.1s)
                    [0.5, 'note', 'E4', 0.5,  1.0], // starts 0.25s, ends 0.75s (cued in lookahead at 0.1s)
                    [0.5, 'note', 'G4', 0.25, 0.2], // starts 0.25s, ends 0.35s (both start & stop in lookahead!)
                    [1.5, 'note', 'C5', 0.75, 1.0]  // starts 0.75s (in next frame — must never fire)
                ]
            }
        ]
    });

    const synth = stage.getObject(1);
    stage.start(0, 0);

    // First frame [0, 0.5s) already scheduled C4 (0.0s), E4 (0.25s), G4 (0.25s..0.35s)
    equals(synth.log, [
        ['start', 0,    60, 0.75],
        ['start', 0.25, 64, 0.5],
        ['start', 0.25, 67, 0.25],
        ['stop',  0.35, 67]
    ]);

    // Click Stop at t = 0.1s: all three voices (playing C4, cued E4, cued G4) receive stop(0.1)
    transport.context.currentTime = 0.1;
    stage.stop(0.1);

    const stopsAtCut = synth.log.slice(4);
    is(stopsAtCut.length, 3);
    equals(
        stopsAtCut.map(([, t, p]) => [t, p]).sort((a, b) => a[1] - b[1]),
        [[0.1, 60], [0.1, 64], [0.1, 67]]
    );

    // Subsequent frames must NOT emit C5 or any other events
    const countAfterStop = synth.log.length;
    transport.pushFrame(0.5, 1.0);
    transport.pushFrame(1.0, 1.5);
    is(synth.log.length, countAfterStop);
    is(stage.status, 'idle');

    stage.destroy();
});
