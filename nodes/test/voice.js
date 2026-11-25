
import {
    assertAlmostEquals as approx,
    assertEquals as equals,
    assertStrictEquals as is,
    assertThrows as throws
} from 'jsr:@std/assert@1';
import Stream from 'fn/stream/stream.js';


// Minimal Web Audio mocks for running node tests in Deno (browser globals untouched)
class MockAudioParam {
    constructor(value = 0) {
        this.value = value;
        this.calls = [];
    }

    setValueAtTime(v, t) {
        this.value = v;
        this.calls.push(['set', v, t]);
        return this;
    }

    linearRampToValueAtTime(v, t) {
        this.calls.push(['linear', v, t]);
        return this;
    }

    exponentialRampToValueAtTime(v, t) {
        this.calls.push(['exponential', v, t]);
        return this;
    }

    setTargetAtTime(v, t, d) {
        this.calls.push(['target', v, t, d]);
        return this;
    }

    cancelScheduledValues(t) {
        this.calls.push(['cancel', t]);
        return this;
    }

    cancelAndHoldAtTime(t) {
        this.calls.push(['hold', t]);
        return this;
    }
}

class MockNode {
    constructor(context) {
        this.context      = context;
        this.connected    = [];
        this.disconnected = 0;
    }

    connect(...args) {
        this.connected.push(args);
        return args[0];
    }

    disconnect() {
        this.disconnected++;
    }
}

class MockGainNode extends MockNode {
    constructor(context, opts = {}) {
        super(context);
        this.gain = new MockAudioParam(opts.gain ?? 1);
        if (context && context._gainNodes) context._gainNodes.push(this);
    }
}

class MockConstantSourceNode extends MockNode {
    constructor(context, opts = {}) {
        super(context);
        this.offset  = new MockAudioParam(opts.offset ?? 1);
        this.started = [];
        this.stopped = [];
        if (context && context._constantNodes) context._constantNodes.push(this);
    }

    start(t = 0) { this.started.push(t); }
    stop(t = 0)  { this.stopped.push(t); }
}

class MockOscillatorNode extends MockNode {
    constructor(context, opts = {}) {
        super(context);
        this.type      = opts.type || 'sine';
        this.frequency = new MockAudioParam(opts.frequency ?? 440);
        this.detune    = new MockAudioParam(opts.detune ?? 0);
        this.started   = [];
        this.stopped   = [];
    }

    start(t = 0) { this.started.push(t); }
    stop(t = 0)  { this.stopped.push(t); }
}

class MockAudioBufferSourceNode extends MockNode {
    constructor(context, opts = {}) {
        super(context);
        this.buffer       = opts.buffer || null;
        this.loop         = !!opts.loop;
        this.loopStart    = opts.loopStart || 0;
        this.loopEnd      = opts.loopEnd || 0;
        this.playbackRate = new MockAudioParam(opts.playbackRate ?? 1);
        this.detune       = new MockAudioParam(0);
        this.started      = [];
        this.stopped      = [];
        context._bufferNodes.push(this);
    }

    start(when = 0, offset = 0) { this.started.push([when, offset]); }
    stop(when = 0)              { this.stopped.push(when); }
}

function createMockContext(currentTime = 0) {
    const gainNodes     = [];
    const constantNodes = [];
    const bufferNodes   = [];
    const context = {
        currentTime,
        sampleRate: 48000,
        _gainNodes: gainNodes,
        _constantNodes: constantNodes,
        _bufferNodes: bufferNodes,
        destination: { label: 'destination' },
        createGain() {
            return new MockGainNode(context);
        },
        decodeAudioData() {
            return Promise.resolve({ duration: 2.0, sampleRate: 48000, numberOfChannels: 1 });
        }
    };
    return context;
}

// Install missing Web Audio constructor stubs before dynamic-importing node modules
function installWebAudioStubs() {
    const stubs = {
        AudioNode:                   MockNode,
        AudioParam:                  MockAudioParam,
        GainNode:                    MockGainNode,
        ConstantSourceNode:          MockConstantSourceNode,
        OscillatorNode:              MockOscillatorNode,
        AudioBufferSourceNode:       MockAudioBufferSourceNode,
        AnalyserNode:                class extends MockNode {},
        BiquadFilterNode:            class extends MockNode { constructor(c, o = {}) { super(c); this.type = o.type || 'lowpass'; this.frequency = new MockAudioParam(o.frequency ?? 350); this.Q = new MockAudioParam(o.Q ?? 1); this.gain = new MockAudioParam(o.gain ?? 0); } },
        ConvolverNode:               class extends MockNode {},
        DelayNode:                   class extends MockNode { constructor(c, o = {}) { super(c); this.delayTime = new MockAudioParam(o.delayTime ?? 0); } },
        DynamicsCompressorNode:      class extends MockNode {},
        IIRFilterNode:               class extends MockNode {},
        MediaElementAudioSourceNode: class extends MockNode {},
        MediaStreamAudioSourceNode:  class extends MockNode {},
        MediaStreamAudioDestinationNode: class extends MockNode {},
        ChannelMergerNode:           class extends MockNode {},
        PannerNode:                  class extends MockNode {},
        ChannelSplitterNode:         class extends MockNode {},
        WaveShaperNode:              class extends MockNode { constructor(c, o = {}) { super(c); this.curve = o.curve || null; this.oversample = o.oversample || 'none'; } },
        StereoPannerNode:            class extends MockNode { constructor(c, o = {}) { super(c); this.pan = new MockAudioParam(o.pan ?? 0); } }
    };

    for (const [name, Ctor] of Object.entries(stubs)) {
        if (!(name in globalThis)) globalThis[name] = Ctor;
    }
}

installWebAudioStubs();

const nodesModule       = await import('../../modules/nodes.js');
const { default: Graph }      = await import('../../modules/graph.js');
const { default: SampleMap }  = await import('../sample-map.js');
const { default: Envelope }   = await import('../envelope.js');
const { default: Tone }       = await import('../tone.js');
const { default: Tick }       = await import('../tick.js');
const { default: Flanger }    = await import('../flanger.js');
const { default: Saturator }  = await import('../saturator.js');
const { default: Subtract1 }  = await import('../subtract-1.js');
const { default: Monophonic } = await import('../monophonic.js');
const { default: Polyphonic } = await import('../../objects/polyphonic.js');
const { default: Events }     = await import('../../modules/events.js');
const { t60 }                 = await import('../../modules/constants.js');

// Register custom voice nodes if not already registered
if (!nodesModule.constructors['sample'])   nodesModule.register('sample',   SampleMap);
if (!nodesModule.constructors['envelope']) nodesModule.register('envelope', Envelope);
if (!nodesModule.constructors['tone'])     nodesModule.register('tone',     Tone);


Deno.test('SampleMap.stop() releases playing notes cleanly and cancels cued future notes silently', async () => {
    const context = createMockContext(0);
    const fakeUrl = 'https://example.test/pluck.wav';
    const origFetch = globalThis.fetch;

    // Stub fetch so SampleMap.preloadData() populates bufferCache synchronously for tests
    globalThis.fetch = () => Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8))
    });

    try {
        const regions = [{ src: fakeUrl, frequency: 'A4', gain: 1, attack: 0, release: 0.25 }];
        await SampleMap.preloadData(context, { regions });

        // 1. Playing note: start at 0.0s, stop at 0.1s -> releases over 0.25s tail (end 0.35s)
        const playing = new SampleMap(context, { regions });
        playing.start(0, 69, 0.8);
        is(context._bufferNodes.length, 1);

        context.currentTime = 0.1;
        playing.stop(0.1);
        approx(playing.stopTime, 0.35, 1e-9);
        is(playing.status, 'running');
        equals(context._bufferNodes[0].stopped, [0.35]);

        // 2. Cued future note: start at 0.25s, stop at 0.1s -> cancelled silently with no tail
        const cued = new SampleMap(context, { regions });
        cued.start(0.25, 69, 0.8);
        is(context._bufferNodes.length, 2);

        const cuedGain = context._gainNodes[context._gainNodes.length - 1];
        cued.stop(0.1);

        is(cued.stopTime, 0.25);
        is(cued.status, 'idle');
        equals(context._bufferNodes[1].stopped, [0]);
        // GainNode stays connected for pooled reuse while silenced at 0
        is(cuedGain.disconnected, 0);
        equals(cuedGain.gain.calls.slice(-2), [
            ['cancel', 0],
            ['set', 0, 0]
        ]);
    }
    finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test('Monophonic hybrid voice (SampleMap + Envelope) releases playing notes and cancels cued notes', async () => {
    const context = createMockContext(0);
    const fakeUrl = 'https://example.test/hybrid.wav';
    const origFetch = globalThis.fetch;

    globalThis.fetch = () => Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8))
    });

    try {
        const regions = [{ src: fakeUrl, frequency: 'C4', gain: 1, attack: 0, release: 0.2 }];
        await SampleMap.preloadData(context, { regions });

        const voiceDef = {
            nodes: {
                source:   { type: 'sample', data: { regions } },
                envelope: { type: 'envelope', data: {
                    attack:  [[0, 'set', 1]],
                    release: [[0, 'target', 0, 0.35 / t60]]
                }},
                gain:     { type: 'gain', data: { gain: 0 } }
            },
            connections: [
                ['source',   'gain', 'output'],
                ['envelope', 'gain.gain'],
                ['detune',   'source.detune']
            ]
        };

        // 1. Playing voice: stop at 0.1s > start 0.0s -> keeps longest release tail (envelope 0.35s)
        const v1 = new Monophonic(context, voiceDef);
        v1.start(0, 60, 0.7);
        context.currentTime = 0.1;
        v1.stop(0.1);
        approx(v1.stopTime, 0.45, 1e-6);
        is(Monophonic.isIdle(v1), false);

        // 2. Cued voice in lookahead: stop at 0.1s <= start 0.25s -> silent cancel, immediately idle
        const constStart = context._constantNodes.length;
        const gainStart  = context._gainNodes.length;
        const v2 = new Monophonic(context, voiceDef);
        v2.start(0.25, 64, 0.7);
        v2.stop(0.1);

        is(v2.stopTime, 0.25);
        is(v2.status, 'idle');
        is(Monophonic.isIdle(v2), true);

        // Envelope's internal constant and output gain both cancelled scheduled automation at 0.25s
        const envConst = context._constantNodes.slice(constStart).find((c) => c.offset.calls.length);
        const envGain  = context._gainNodes.slice(gainStart).find((g) => g.gain.calls.some((c) => c[0] === 'cancel' && c[1] === 0.25));
        equals(envConst.offset.calls.slice(-1), [['cancel', 0.25]]);
        equals(envGain.gain.calls.slice(-1),    [['cancel', 0.25]]);
    }
    finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test('Tone.stop() cancels cued future notes silently and releases playing notes with tail', () => {
    const context = createMockContext(0);

    // 1. Cued future tone: stop at 0.1s <= start 0.3s -> cancels scheduled attack, idle immediately
    const t1 = new Tone(context, { attack: 0.01, release: 0.2 });
    const t1Gain = context._gainNodes[context._gainNodes.length - 1];
    t1.start(0.3, 440, 0.5);
    context.currentTime = 0.1;
    t1.stop(0.1);

    is(t1.stopTime, 0.3);
    is(t1.status, 'idle');
    equals(t1Gain.gain.calls.slice(-1), [['cancel', 0.3]]);

    // 2. Playing tone: stop at 0.4s > start 0.0s -> runs 0.2s release tail (end 0.6s)
    const t2 = new Tone(context, { attack: 0.01, release: 0.2 });
    t2.start(0, 440, 0.5);
    context.currentTime = 0.4;
    t2.stop(0.4);

    approx(t2.stopTime, 0.6, 1e-9);
    is(t2.status, 'running');
});

Deno.test('Flanger, Saturator, Subtract1, and Tick construct cleanly with direct connect() chains', () => {
    const context = createMockContext(0);

    const flanger = new Flanger(context, { type: 'sine', frequency: 2, feedback: 0.25, depth: 0.004, delay: 0.02, mix: 0.7 });
    is(flanger instanceof MockGainNode, true);
    is(flanger.type, 'sine');
    is(flanger.frequency.value, 2);
    is(flanger.feedback.value, 0.25);
    is(flanger.depth.value, 0.004);
    is(flanger.delay.value, 0.02);
    is(flanger.mix.value, 0.7);
    flanger.destroy();

    const saturator = new Saturator(context, { shape: 'tanh', cutoff: 500, exciterGain: 3 });
    is(saturator instanceof MockGainNode, true);
    is(saturator.shape, 'tanh');
    is(saturator.cutoff.value, 500);
    is(saturator.exciterGain.value, 3);
    is(saturator.curve.length, 8192);
    saturator.destroy();

    const sub = new Subtract1(context);
    is(sub instanceof MockGainNode, true);
    is(sub.gain.value, 32);
    is(sub.connected.length, 1);
    sub.destroy();

    const tick = new Tick(context, { gain: 0.5, attack: 0.002, release: 0.05 });
    is(tick.numberOfOutputs, 1);
    is(tick.gain.value, 0.5);
    tick.start(0.1, 440, 0.5);
    tick.destroy();
});

Deno.test('Graph wires connect() chains with nodes, AudioParams, channel indices, and "this" mixin', () => {
    const context = createMockContext(0);

    // 1. Standard graph with multi-hop chain, channel indices, and AudioParam terminal
    const graph = new Graph(context, {
        nodes: {
            splitter: { type: 'channel-splitter', data: {} },
            filter:   { type: 'biquad-filter',    data: {} },
            gain:     { type: 'gain',             data: { gain: 0 } },
            lfo:      { type: 'constant',         data: { offset: 1 } },
            output:   { type: 'channel-merger',   data: {} }
        },
        connections: [
            ['splitter', 1, 'filter', 'gain', 0, 1, 'output'],
            ['lfo', 'gain.gain']
        ]
    });

    const splitter = Graph.get(graph, 'splitter');
    const filter   = Graph.get(graph, 'filter');
    const gain     = Graph.get(graph, 'gain');
    const lfo      = Graph.get(graph, 'lfo');
    const output   = Graph.get(graph, 'output');

    equals(splitter.connected, [[filter, 1]]);
    equals(filter.connected,   [[gain]]);
    equals(gain.connected,     [[output, 0, 1]]);
    equals(lfo.connected,      [[gain.gain]]);

    // 2. AudioNode subclass using Graph as mixin with 'this' bypassing Graph.prototype.connect
    class SubclassedNode extends MockGainNode {
        constructor(ctx) {
            super(ctx);
            new Graph(ctx, {
                nodes: {
                    filter: { type: 'biquad-filter', data: {} },
                    output: { type: 'gain',          data: {} }
                },
                connections: [
                    ['this', 'filter', 'output']
                ]
            }, undefined, this);
        }
    }
    SubclassedNode.prototype.connect    = Graph.prototype.connect;
    SubclassedNode.prototype.disconnect = Graph.prototype.disconnect;

    const sub    = new SubclassedNode(context);
    const subFlt = Graph.get(sub, 'filter');
    const subOut = Graph.get(sub, 'output');

    // 'this' connected directly via AudioNode.prototype.connect, not via subOut
    equals(sub.connected,    [[subFlt]]);
    equals(subFlt.connected, [[subOut]]);
    equals(subOut.connected, []);

    // 3. Unknown node or property throws descriptive errors
    throws(() => new Graph(context, {
        nodes:       { a: { type: 'gain' } },
        connections: [['a', 'missing']]
    }), Error, 'missing');

    throws(() => new Graph(context, {
        nodes:       { a: { type: 'gain' }, b: { type: 'gain' } },
        connections: [['a', 'b.nope']]
    }), Error, 'b.nope');
});

Deno.test('Polyphonic disconnects idle pooled voices on transport frames and reconnects on reuse', () => {
    const context = createMockContext(0);
    const frames  = new Stream();
    const transport = { context, frames };

    const poly = new Polyphonic(transport, {
        voice: {
            nodes:       { osc: { type: 'tone', data: { attack: 0, release: 0.1 } } },
            connections: [['osc', 'output'], ['detune', 'osc.detune']]
        }
    });

    // Start two overlapping voices so the pool holds 2 voices
    const v1 = poly.start(0, 60, 0.5);
    const v2 = poly.start(0, 64, 0.5);
    const v1Out = v1.get('output');
    const v2Out = v2.get('output');

    is(v1Out.connected.length, 1);
    is(v2Out.connected.length, 1);
    is(v1Out.disconnected, 0);

    // Stop v1 at 0.1s (release tail ends 0.2s); keep v2 running
    v1.stop(0.1);
    context.currentTime = 0.15;
    Stream.push(frames, { t1: 0.15, t2: 0.35, b1: 0.3, b2: 0.7 });
    // Still inside release tail -> must stay connected!
    is(v1Out.disconnected, 0);

    // Advance past v1's release tail -> reaper disconnects v1 while v2 stays connected
    context.currentTime = 0.25;
    Stream.push(frames, { t1: 0.25, t2: 0.45, b1: 0.5, b2: 0.9 });
    is(v1Out.disconnected, 1);
    is(v2Out.disconnected, 0);

    // Subsequent frame must not double-disconnect already-disconnected v1
    Stream.push(frames, { t1: 0.45, t2: 0.65, b1: 0.9, b2: 1.3 });
    is(v1Out.disconnected, 1);

    // Next note reuses v1 from the pool and reconnects it to output
    const v3 = poly.start(0.3, 67, 0.5);
    is(v3, v1);
    is(v1Out.connected.length, 2);

    poly.destroy();
});

Deno.test('Polyphonic.maxVoices steals earliest-releasing SampleMap voice with clean fade and zero leaked sources', async () => {
    const prevMax   = Polyphonic.maxVoices;
    const origFetch = globalThis.fetch;
    const context   = createMockContext(0);
    const frames    = new Stream();
    const transport = { context, frames };
    const fakeUrl   = 'https://example.test/steal.wav';

    globalThis.fetch = () => Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8))
    });

    try {
        Polyphonic.maxVoices = 3;
        const regions = [{ src: fakeUrl, frequency: 'C4', gain: 1, attack: 0, release: 0.4 }];
        await SampleMap.preloadData(context, { regions });

        const poly = new Polyphonic(transport, {
            voice: {
                nodes:       { source: { type: 'sample', data: { regions, detuneable: false } } },
                connections: [['source', 'output']]
            }
        });

        // Fill all 3 slots: v1 held (oldest), v2 releasing (ends 0.55s), v3 releasing (ends 0.48s)
        const v1 = poly.start(0.0,  60, 0.7);
        const v2 = poly.start(0.05, 64, 0.7);
        const v3 = poly.start(0.06, 67, 0.7);
        v2.stop(0.15);
        v3.stop(0.08);
        is(poly.activeCount, 3);
        is(poly.poolSize, 3);

        // 4th note at 0.25s must steal v3 (earliest-ending releasing voice), NOT held v1
        const buf3 = context._bufferNodes[2];
        const v4 = poly.start(0.25, 72, 0.8);
        is(v4, v3);
        is(poly.activeCount, 3);
        is(poly.poolSize, 3);

        // Stolen bufferNode fades to 0 by 0.2495s and stops inside the silent guard band at 0.24975s
        approx(buf3.stopped[buf3.stopped.length - 1], 0.24975, 1e-9);
        const v3GainCalls = context._gainNodes.find((g) =>
            g.gain && g.gain.calls.some((c) => c[0] === 'set' && c[1] === 0 && Math.abs(c[2] - 0.2495) < 1e-9)
        );
        is(Boolean(v3GainCalls), true);

        // Stop v4 so all voices except v1 finish, then verify live lowering trims pool on reap
        v4.stop(0.3);
        Polyphonic.maxVoices = 2;
        // 5th note at 0.35s: activeCount (3) > maxVoices (2) -> chokes 2 voices so activeCount drops to 2
        poly.start(0.35, 74, 0.6);
        is(poly.activeCount, 2);

        // Advance clock past all stops and reap -> idle excess voice destroyed down to poolSize === 2
        context.currentTime = 1.0;
        Stream.push(frames, { t1: 1.0, t2: 1.2, b1: 2.0, b2: 2.4 });
        is(poly.poolSize, 2);

        poly.destroy();
    }
    finally {
        Polyphonic.maxVoices = prevMax;
        globalThis.fetch     = origFetch;
    }
});

Deno.test('Polyphonic.maxVoices enforces a module-level budget across multiple Polyphonic instances', () => {
    const prevMax   = Polyphonic.maxVoices;
    const context   = createMockContext(0);
    const frames    = new Stream();
    const transport = { context, frames };
    const voiceDef  = {
        nodes:       { osc: { type: 'tone', data: { attack: 0, release: 0.3 } } },
        connections: [['osc', 'output']]
    };

    try {
        Polyphonic.maxVoices = 3;
        const polyA = new Polyphonic(transport, { voice: voiceDef });
        const polyB = new Polyphonic(transport, { voice: voiceDef });

        // Start 2 held voices on A and 1 on B (total = 3 === maxVoices)
        const a1 = polyA.start(0.0,  60, 0.5);
        const a2 = polyA.start(0.05, 64, 0.5);
        const b1 = polyB.start(0.10, 67, 0.5);
        is(polyA.activeCount + polyB.activeCount, 3);

        // 2nd note on B at 0.20s steals oldest voice across the module (a1 on polyA)
        const b2 = polyB.start(0.20, 72, 0.5);
        is(b2 !== a1, true);
        is(a1.stopTime, 0.20);
        is(polyA.activeCount, 1);
        is(polyB.activeCount, 2);
        is(polyA.activeCount + polyB.activeCount, 3);

        // Validation rejects invalid maxVoices values
        throws(() => { Polyphonic.maxVoices = 0; },   RangeError);
        throws(() => { Polyphonic.maxVoices = -4; },  RangeError);
        throws(() => { Polyphonic.maxVoices = NaN; }, RangeError);

        polyA.destroy();
        polyB.destroy();
    }
    finally {
        Polyphonic.maxVoices = prevMax;
    }
});

Deno.test('DefaultInput ignores stale stop events for voices stolen and recycled by Polyphonic.maxVoices', () => {
    const prevMax   = Polyphonic.maxVoices;
    const context   = createMockContext(0);
    const frames    = new Stream();
    const transport = { context, frames };
    const events    = new Events();

    const send = (input, idx) => {
        const ev = events.at(idx);
        input.push(ev);
        ev.release();
    };

    try {
        Polyphonic.maxVoices = 2;
        const poly = new Polyphonic(transport, {
            voice: {
                nodes:       { osc: { type: 'tone', data: { attack: 0, release: 0.2 } } },
                connections: [['osc', 'output']]
            }
        });
        const input = poly.input(0);

        // Note 1 (id=1) at 0.0s and Note 2 (id=2) at 0.1s fill the 2-voice cap
        send(input, events.writeStart(0.0, 1, 60, 0.5, 0, 1));
        send(input, events.writeStart(0.1, 1, 64, 0.5, 0, 2));
        is(poly.activeCount, 2);

        // Note 3 (id=3) at 0.2s steals and reuses Note 1's voice
        send(input, events.writeStart(0.2, 1, 67, 0.5, 0, 3));
        is(poly.activeCount, 2);
        is(poly.poolSize, 2);

        // Delayed stop for stolen Note 1 (id=1) at 0.25s MUST NOT stop Note 3!
        send(input, events.writeStop(0.25, 1, 60, 0, 0, 1));
        context.currentTime = 0.5;
        // Both Note 2 and Note 3 are still held (neither was stopped)
        is(poly.activeCount, 2);

        // Note 3's own stop (id=3) at 0.6s stops Note 3 normally (release ends at 0.8s)
        send(input, events.writeStop(0.6, 1, 67, 0, 0, 3));
        context.currentTime = 0.85;
        is(poly.activeCount, 1);

        poly.destroy();
    }
    finally {
        Polyphonic.maxVoices = prevMax;
    }
});

Deno.test('Polyphonic STEALGUARD (0.005s) protects fresh voices and drops simultaneous bursts without voice setup', async () => {
    const prevMax   = Polyphonic.maxVoices;
    const origFetch = globalThis.fetch;
    const context   = createMockContext(0);
    const frames    = new Stream();
    const transport = { context, frames };
    const fakeUrl   = 'https://example.test/guard.wav';

    globalThis.fetch = () => Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8))
    });

    try {
        Polyphonic.maxVoices = 2;
        const regions = [{ src: fakeUrl, frequency: 'C4', gain: 1, attack: 0, release: 0.2 }];
        await SampleMap.preloadData(context, { regions });

        const poly = new Polyphonic(transport, {
            voice: {
                nodes:       { source: { type: 'sample', data: { regions, detuneable: false } } },
                connections: [['source', 'output']]
            }
        });

        // Fill cap with 2 simultaneous notes at 0.500s
        const v1 = poly.start(0.500, 60, 0.7);
        const v2 = poly.start(0.500, 64, 0.7);
        is(context._bufferNodes.length, 2);

        // Excess notes at identical time (0.500s) and within 0.005s (0.504s) are dropped with zero buffer setup
        is(poly.start(0.500, 67, 0.7), undefined);
        is(poly.start(0.504, 72, 0.7), undefined);
        is(context._bufferNodes.length, 2);
        is(poly.activeCount, 2);
        is(poly.poolSize, 2);
        is(v1.stopTime, undefined);
        is(v2.stopTime, undefined);

        // Once 0.005s has elapsed (0.506s), stealing succeeds normally
        const v3 = poly.start(0.506, 76, 0.7);
        is(v3, v1);
        is(context._bufferNodes.length, 3);

        // Mixed ages: fresh releasing voice (v3 at 0.506s) is protected at 0.509s, so older held v2 (0.500s) is stolen
        v3.stop(0.507);
        const v4 = poly.start(0.509, 79, 0.7);
        is(v4, v2);
        is(context._bufferNodes.length, 4);

        poly.destroy();
    }
    finally {
        Polyphonic.maxVoices = prevMax;
        globalThis.fetch     = origFetch;
    }
});
