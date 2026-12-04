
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
const { default: requestBuffer, getBuffer } = await import('../../modules/request-buffer.js');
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

Deno.test('Polyphonic ignores stale stop events for voices stolen and recycled by Polyphonic.maxVoices', () => {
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

        // Note 1 (id=1) at 0.0s and Note 2 (id=2) at 0.1s fill the 2-voice cap
        send(poly, events.writeStart(0.0, 1, 60, 0.5, 0, 1));
        send(poly, events.writeStart(0.1, 1, 64, 0.5, 0, 2));
        is(poly.activeCount, 2);

        // Note 3 (id=3) at 0.2s steals and reuses Note 1's voice
        send(poly, events.writeStart(0.2, 1, 67, 0.5, 0, 3));
        is(poly.activeCount, 2);
        is(poly.poolSize, 2);

        // Delayed stop for stolen Note 1 (id=1) at 0.25s MUST NOT stop Note 3!
        send(poly, events.writeStop(0.25, 1, 60, 0, 0, 1));
        context.currentTime = 0.5;
        // Both Note 2 and Note 3 are still held (neither was stopped)
        is(poly.activeCount, 2);

        // Note 3's own stop (id=3) at 0.6s stops Note 3 normally (release ends at 0.8s)
        send(poly, events.writeStop(0.6, 1, 67, 0, 0, 3));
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

Deno.test('SampleMap staggers overlapping region.offset starts by pitch-scaled lead without chopping buffer start', async () => {
    const context   = createMockContext(0);
    const urlA      = 'https://example.test/sample-a.wav';
    const urlB      = 'https://example.test/sample-b.wav';
    const urlC      = 'https://example.test/sample-c.wav';
    const origFetch = globalThis.fetch;

    globalThis.fetch = () => Promise.resolve({
        ok:          true,
        status:      200,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8))
    });

    try {
        // 1. Same-pitch stack A=2ms, B=3ms, C=5ms: C plays first (+0ms), B after +2ms, A after +3ms, all from 0
        const stackRegions = [
            { src: urlA, frequency: 'C4', offset: 0.002, gain: 1, attack: 0, release: 0.2 },
            { src: urlB, frequency: 'C4', offset: 0.003, gain: 1, attack: 0, release: 0.2 },
            { src: urlC, frequency: 'C4', offset: 0.005, gain: 1, attack: 0, release: 0.2 }
        ];
        await SampleMap.preloadData(context, { regions: stackRegions });
        const stack = new SampleMap(context, { regions: stackRegions, detuneable: false });

        stack.start(1.0, 60, 0.8);
        is(context._bufferNodes.length, 3);
        approx(context._bufferNodes[0].started[0][0], 1.003, 1e-6); // A delayed by 5 - 2 = 3ms
        is(context._bufferNodes[0].started[0][1],     0);           // plays from start of file (0)
        approx(context._bufferNodes[1].started[0][0], 1.002, 1e-6); // B delayed by 5 - 3 = 2ms
        is(context._bufferNodes[1].started[0][1],     0);
        approx(context._bufferNodes[2].started[0][0], 1.000, 1e-6); // C plays immediately
        is(context._bufferNodes[2].started[0][1],     0);

        // 2. Mid-note chase (0.05s into note at unity pitch): buffer offsets stay phase-locked (0.047, 0.048, 0.050)
        stack.start(2.0, 60, 0.8, 0.05);
        is(context._bufferNodes.length, 6);
        approx(context._bufferNodes[3].started[0][0], 2.0,   1e-6);
        approx(context._bufferNodes[3].started[0][1], 0.047, 1e-6);
        approx(context._bufferNodes[4].started[0][1], 0.048, 1e-6);
        approx(context._bufferNodes[5].started[0][1], 0.050, 1e-6);

        // 3. Cross-pitch transposition (C4 & E4 both offset 4ms, played at D4 = MIDI 62)
        //    rateA = 2^(+2/12), rateB = 2^(-2/12); leadA = 0.004 / rateA, leadB = 0.004 / rateB
        const crossRegions = [
            { src: urlA, frequency: 'C4', offset: 0.004, gain: 1, attack: 0, release: 0.2 },
            { src: urlB, frequency: 'E4', offset: 0.004, gain: 1, attack: 0, release: 0.2 }
        ];
        const cross = new SampleMap(context, { regions: crossRegions, detuneable: false });
        cross.start(3.0, 62, 0.8);
        is(context._bufferNodes.length, 8);
        const rateA     = Math.pow(2,  2 / 12);
        const rateB     = Math.pow(2, -2 / 12);
        const expectedA = 3.0 + (0.004 / rateB - 0.004 / rateA);
        approx(context._bufferNodes[6].started[0][0], expectedA, 1e-5);
        approx(context._bufferNodes[7].started[0][0], 3.0,       1e-6);

        // 4. Negative offsets work seamlessly: A=-2ms, B=+3ms -> B starts at +0ms, A at +5ms
        const negRegions = [
            { src: urlA, frequency: 'C4', offset: -0.002, gain: 1, attack: 0, release: 0.2 },
            { src: urlB, frequency: 'C4', offset:  0.003, gain: 1, attack: 0, release: 0.2 }
        ];
        const neg = new SampleMap(context, { regions: negRegions, detuneable: false });
        neg.start(4.0, 60, 0.8);
        is(context._bufferNodes.length, 10);
        approx(context._bufferNodes[8].started[0][0], 4.005, 1e-6);
        approx(context._bufferNodes[9].started[0][0], 4.000, 1e-6);

        // 5. Stopping between staggered starts cancels not-yet-started source silently via stop(0)
        neg.stop(4.002);
        is(context._bufferNodes[8].stopped[0],     0);          // A (starts at 4.005) cancelled silently
        approx(context._bufferNodes[9].stopped[0], 4.202, 1e-6); // B (started at 4.000) releases normally

        stack.destroy();
        cross.destroy();
        neg.destroy();
    }
    finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test('SampleMap crossfades gainrange in log (dB) space with 0.5 at geometric midpoint and linear fallback at 0', async () => {
    const context   = createMockContext(0);
    const urlSoft   = 'https://example.test/vel-soft.wav';
    const urlLoud   = 'https://example.test/vel-loud.wav';
    const urlZero   = 'https://example.test/vel-zero.wav';
    const origFetch = globalThis.fetch;

    globalThis.fetch = () => Promise.resolve({
        ok:          true,
        status:      200,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8))
    });

    const toGain = (db) => Math.pow(10, db / 20);

    try {
        // Two complementary velocity layers crossfading over a 12 dB wing [-18 dB .. -6 dB]
        const regions = [
            { src: urlSoft, frequency: 'C4', gain: 1, gainrange: [0, 0, '-18dB', '-6dB'],     noterange: [56, 60, 64, 68] },
            { src: urlLoud, frequency: 'C4', gain: 1, gainrange: ['-18dB', '-6dB', '0dB', 4], noterange: [56, 60, 64, 68] }
        ];
        await SampleMap.preloadData(context, { regions });
        const sample = new SampleMap(context, { regions, detuneable: false });

        // Helper to read the latest scheduled gain level of the last N created gain nodes
        function latestLevels(count) {
            return context._gainNodes
                .slice(-count)
                .map((gn) => gn.gain.calls[gn.gain.calls.length - 1][1]);
        }

        // 1. At exact dB midpoint (-12 dB), both layers get exact 0.5 * gain (summing to 1.0 * gain)
        const midGain = toGain(-12);
        sample.start(1.0, 62, midGain);
        let [softMid, loudMid] = latestLevels(2);
        approx(softMid / midGain, 0.5, 1e-6);
        approx(loudMid / midGain, 0.5, 1e-6);
        approx((softMid + loudMid) / midGain, 1.0, 1e-6);

        // 2. At -15 dB (1/4 across the 12 dB fade), weights are 0.75 soft / 0.25 loud
        const q1Gain = toGain(-15);
        sample.start(2.0, 62, q1Gain);
        let [softQ1, loudQ1] = latestLevels(2);
        approx(softQ1 / q1Gain, 0.75, 1e-6);
        approx(loudQ1 / q1Gain, 0.25, 1e-6);
        approx((softQ1 + loudQ1) / q1Gain, 1.0, 1e-6);

        // 3. At -9 dB (3/4 across the 12 dB fade), weights are 0.25 soft / 0.75 loud
        const q3Gain = toGain(-9);
        sample.start(3.0, 62, q3Gain);
        let [softQ3, loudQ3] = latestLevels(2);
        approx(softQ3 / q3Gain, 0.25, 1e-6);
        approx(loudQ3 / q3Gain, 0.75, 1e-6);
        approx((softQ3 + loudQ3) / q3Gain, 1.0, 1e-6);

        // 4. Noterange fade remains linear in MIDI note space (midpoint 58 of [56, 60] -> 0.5)
        sample.start(4.0, 58, midGain);
        let [softNote, loudNote] = latestLevels(2);
        approx(softNote / midGain, 0.25, 1e-6); // 0.5 note fade * 0.5 gain fade
        approx(loudNote / midGain, 0.25, 1e-6);

        // 5. Fade-in starting from 0 (-∞ dB) falls back gracefully to linear without NaN/-Infinity
        const zeroRegions = [
            { src: urlZero, frequency: 'C4', gain: 1, gainrange: [0, 0.25, 1, 1] }
        ];
        await SampleMap.preloadData(context, { regions: zeroRegions });
        const zeroSample = new SampleMap(context, { regions: zeroRegions, detuneable: false });
        zeroSample.start(5.0, 60, 0.125);
        const [zeroLvl] = latestLevels(1);
        approx(zeroLvl / 0.125, 0.5, 1e-6);

        sample.destroy();
        zeroSample.destroy();
    }
    finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test('SampleMap resolves relative region URLs against base (with fallback to canonical url)', async () => {
    const context   = createMockContext(0);
    const fetched   = [];
    const origFetch = globalThis.fetch;

    globalThis.fetch = (url) => {
        fetched.push(url);
        if (String(url).endsWith('.json')) {
            return Promise.resolve({
                ok:      true,
                status:  200,
                headers: new Headers({ 'content-type': 'application/json' }),
                json:    () => Promise.resolve({
                    name:    'Remote With Base',
                    url:     'https://cdn.example.test/kits/drums.json',
                    base:    './audio/',
                    regions: [{ url: 'kick.wav', srclow: 'kick.m4a', frequency: 'C2' }]
                })
            });
        }
        return Promise.resolve({
            ok:          true,
            status:      200,
            arrayBuffer: () => Promise.resolve(new ArrayBuffer(8))
        });
    };

    try {
        // 1. Inline regions with canonical url only (legacy url/urlloq converted to src/srclow on import)
        const urlOnlyData = {
            url:     'https://cdn.example.test/VCSL/piano.json',
            regions: [{ url: './piano/C4.wav', urlloq: './piano/C4.m4a', frequency: 'C4' }]
        };
        await SampleMap.preloadData(context, urlOnlyData);
        const urlOnlySample = new SampleMap(context, urlOnlyData);

        is(urlOnlySample.url, 'https://cdn.example.test/VCSL/piano.json');
        is(urlOnlySample.base, undefined);
        // Authored relative paths remain untouched on regions while resolved URLs are fetched
        is(urlOnlySample.regions[0].src, './piano/C4.wav');
        is(urlOnlySample.regions[0].srclow, './piano/C4.m4a');
        is(urlOnlySample.regions[0].url, undefined);
        is(urlOnlySample.regions[0].urlloq, undefined);
        is(fetched.includes('https://cdn.example.test/VCSL/piano/C4.m4a'), true);

        // 2. Inline regions with both canonical url and explicit base overriding sample location
        const baseOverrideData = {
            url:     'https://sound.io/maps/my-piano.json',
            base:    'https://cdn.example.test/samples/',
            regions: [{ src: './upright/A4.wav', frequency: 'A4' }]
        };
        await SampleMap.preloadData(context, baseOverrideData);
        const baseSample = new SampleMap(context, baseOverrideData);

        is(baseSample.url, 'https://sound.io/maps/my-piano.json');
        is(baseSample.base, 'https://cdn.example.test/samples/');
        is(baseSample.regions[0].src, './upright/A4.wav');
        is(fetched.includes('https://cdn.example.test/samples/upright/A4.wav'), true);

        // Verify start() resolves relative region URL synchronously against base
        const prevCount = context._bufferNodes.length;
        baseSample.start(0, 69, 1);
        is(context._bufferNodes.length, prevCount + 1);

        // 3. JSON loaded via src whose relative `base` resolves against canonical `url`
        const mapUrl = 'https://cdn.example.test/kits/drums.json';
        await SampleMap.preloadData(context, { src: mapUrl });
        const remoteSample = new SampleMap(context, { src: mapUrl });

        is(remoteSample.url, 'https://cdn.example.test/kits/drums.json');
        is(remoteSample.base, 'https://cdn.example.test/kits/audio/');
        is(remoteSample.regions[0].src, 'kick.wav');
        is(remoteSample.regions[0].srclow, 'kick.m4a');
        is(remoteSample.regions[0].url, undefined);
        is(fetched.includes('https://cdn.example.test/kits/audio/kick.m4a'), true);

        urlOnlySample.destroy();
        baseSample.destroy();
        remoteSample.destroy();
    }
    finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test('SampleMap caches parsed inline data across instances, shares live mutations, and keeps .regions read-only', async () => {
    const context   = createMockContext(0);
    const origFetch = globalThis.fetch;
    globalThis.fetch = () => Promise.resolve({
        ok:          true,
        status:      200,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8))
    });

    try {
        const inlineData = {
            name:    'Shared Inline Map',
            base:    'https://cdn.example.test/shared/',
            regions: [{ src: 'note.wav', frequency: 'A4', gain: 0.5 }]
        };

        await SampleMap.preloadData(context, inlineData);
        const solo   = new SampleMap(context, inlineData);
        const pooled = new SampleMap(context, inlineData);

        // Solo and pooled instances share the exact same cloned regions array (raw JSON untouched)
        is(solo.regions, pooled.regions);
        is(solo.regions[0] !== inlineData.regions[0], true);
        is(solo.regions[0].frequency, 440);
        is(inlineData.regions[0].frequency, 'A4');

        // .regions has no setter
        throws(() => { solo.regions = []; }, TypeError);

        // Mutating solo.regions and solo.base is immediately visible to pooled voice
        solo.regions[0].gain = 0.25;
        solo.base            = 'https://cdn.example.test/shared/';
        is(pooled.regions[0].gain, 0.25);

        // Playback on pooled voice picks up mutated gain synchronously
        const beforeGains = context._gainNodes.length;
        pooled.start(0, 69, 1);
        const regionGain = context._gainNodes[beforeGains];
        approx(regionGain.gain.value, 0.25, 1e-6);

        solo.destroy();
        pooled.destroy();
    }
    finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test('SampleMap allocates .detune lazily only when accessed by voice graph connections', async () => {
    const context   = createMockContext(0);
    const origFetch = globalThis.fetch;
    globalThis.fetch = () => Promise.resolve({
        ok:          true,
        status:      200,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8))
    });

    try {
        const data = { regions: [{ src: 'https://cdn.example.test/lazy/hit.wav', frequency: 440 }] };
        await SampleMap.preloadData(context, data);

        // Without connecting samples.detune, only the single output GainNode is allocated
        const g0       = context._gainNodes.length;
        const unbent   = new SampleMap(context, data);
        is(context._gainNodes.length, g0 + 1);
        unbent.start(0, 69, 1);
        is(context._bufferNodes[context._bufferNodes.length - 1].detune.calls.length, 0);

        // Accessing .detune (as Graph does for ['detune', 'samples.detune']) allocates the detune bus lazily
        const beforeDetune = context._gainNodes.length;
        const detuneBus    = unbent.detune;
        is(context._gainNodes.length, beforeDetune + 1);
        is(unbent.detune, detuneBus);

        unbent.start(0.1, 69, 1);
        is(detuneBus.connected.length, 1);

        unbent.destroy();
    }
    finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test('requestBuffer evicts rejected fetches so retries succeed and populate getBuffer()', async () => {
    const context   = createMockContext(0);
    const url       = 'https://cdn.example.test/flaky/sample.wav';
    const origFetch = globalThis.fetch;
    let attempts    = 0;

    globalThis.fetch = () => {
        attempts++;
        if (attempts === 1) {
            return Promise.resolve({ ok: false, status: 503 });
        }
        return Promise.resolve({
            ok:          true,
            status:      200,
            arrayBuffer: () => Promise.resolve(new ArrayBuffer(8))
        });
    };

    try {
        // First request fails and must not poison cache
        let failed = false;
        try { await requestBuffer(context, url); }
        catch (_) { failed = true; }
        is(failed, true);
        is(getBuffer(context, url), undefined);

        // Second request retries cleanly and populates synchronous getBuffer()
        const buffer = await requestBuffer(context, url);
        is(attempts, 2);
        is(getBuffer(context, url), buffer);
    }
    finally {
        globalThis.fetch = origFetch;
    }
});

Deno.test('Monophonic.reset() delegates to child SampleMap.reset()', async () => {
    const context   = createMockContext(0);
    const origReset = SampleMap.reset;
    let resetCalls  = 0;

    SampleMap.reset = (node, args) => {
        resetCalls++;
        return origReset(node, args);
    };

    try {
        const voice = new Monophonic(context, {
            nodes:       { source: { type: 'sample', data: {} } },
            connections: [['source', 'output']]
        });

        Monophonic.reset(voice);
        is(resetCalls, 1);
        voice.destroy();
    }
    finally {
        SampleMap.reset = origReset;
    }
});

Deno.test('Polyphonic exposes output gain as .gain and lazy .monitor stream', () => {
    const context   = createMockContext(0);
    const transport = { context, frames: new Stream() };
    const poly      = new Polyphonic(transport, {
        gain:  0.75,
        voice: {
            nodes:       { osc: { type: 'tone', data: { attack: 0, release: 0.1 } } },
            connections: [['osc', 'output']]
        }
    });

    // .gain exposes the output GainNode AudioParam and .monitor exposes a lazy Stream
    is(poly.gain.value, 0.75);
    is(poly[0], undefined);
    is(poly.monitor instanceof Stream, true);
    is(poly.monitor.object, poly);
    is(poly.monitor.io, 'monitor');

    poly.destroy();
});

Deno.test('Monophonic.releaseTime guards late stops, clamps on choke(), and clears on reset()', () => {
    const context = createMockContext(0);
    const voice   = new Monophonic(context, {
        nodes:       { osc: { type: 'tone', data: { attack: 0, release: 0.3 } } },
        connections: [['osc', 'output']]
    });

    // Start at 1.0s, stop at 1.5s -> releaseTime is 1.5s while stopTime includes 0.3s release tail
    voice.start(1.0, 60, 0.8);
    is(voice.releaseTime, undefined);
    voice.stop(1.5);
    is(voice.releaseTime, 1.5);
    const tailEnd = voice.stopTime;
    is(tailEnd > 1.5, true);

    // Late stop during the release tail (1.6s > releaseTime 1.5s, < stopTime) is ignored
    voice.stop(1.6);
    is(voice.releaseTime, 1.5);
    is(voice.stopTime, tailEnd);

    // Earlier stop (1.3s < releaseTime 1.5s) reschedules releaseTime and shortens stopTime
    voice.stop(1.3);
    is(voice.releaseTime, 1.3);
    is(voice.stopTime < tailEnd, true);

    // Reset clears releaseTime so a reused voice accepts stops at later times
    Monophonic.reset(voice);
    is(voice.releaseTime, undefined);

    // Cross-choke sets releaseTime so a subsequent late stop cannot re-extend a choked voice
    voice.start(2.0, 64, 0.8);
    voice.choke(2.2);
    is(voice.releaseTime, 2.2);
    is(voice.stopTime, 2.2);
    voice.stop(2.5);
    is(voice.releaseTime, 2.2);
    is(voice.stopTime, 2.2);

    voice.destroy();
});

Deno.test('Polyphonic tracks voices by note id, displaces duplicate u8 ids, reschedules earlier stops, and stops on [Stream.$stop]()', () => {
    const context   = createMockContext(0);
    const frames    = new Stream();
    const transport = { context, frames };
    const events    = new Events();

    const send = (target, idx) => {
        const ev = events.at(idx);
        target.push(ev);
        ev.release();
    };

    const poly = new Polyphonic(transport, {
        voice: {
            nodes:       { osc: { type: 'tone', data: { attack: 0, release: 0.2 } } },
            connections: [['osc', 'output']]
        }
    });

    // Two overlapping same-pitch notes with distinct ids (1 and 2)
    send(poly, events.writeStart(0.0, 1, 60, 0.5, 0, 1));
    send(poly, events.writeStart(0.1, 1, 60, 0.6, 0, 2));
    is(poly.activeCount, 2);

    // Stopping id=1 at 0.5s, then rescheduling earlier to 0.3s, leaves id=2 held
    send(poly, events.writeStop(0.5, 1, 60, 0, 0, 1));
    send(poly, events.writeStop(0.3, 1, 60, 0, 0, 1));
    // Late stop at 0.4s after 0.3s release is ignored
    send(poly, events.writeStop(0.4, 1, 60, 0, 0, 1));
    context.currentTime = 0.55; // past 0.3 + 0.2 release tail, before 0.5 + 0.2
    is(poly.activeCount, 1);

    // Duplicate u8 id=2 at 0.6s displaces old id=2 (stops it at 0.6s -> idle after 0.8s)
    send(poly, events.writeStart(0.6, 1, 64, 0.7, 0, 2));
    is(poly.activeCount, 2);
    context.currentTime = 0.85;
    is(poly.activeCount, 1);

    // [Stream.$stop](1.0) stops remaining active voice at 1.0s and marks Polyphonic 'done'
    poly[Stream.$stop](1.0);
    is(poly.status, 'done');
    context.currentTime = 1.25;
    is(poly.activeCount, 0);

    poly.destroy();
});

Deno.test('Polyphonic[Stream.$stop]() defaults to context.currentTime, skips elapsed releases, and cuts future-cued voices', () => {
    const context   = createMockContext(1.0);
    const frames    = new Stream();
    const transport = { context, frames };
    const poly      = new Polyphonic(transport, {
        voice: {
            nodes:       { osc: { type: 'tone', data: { attack: 0, release: 0.2 } } },
            connections: [['osc', 'output']]
        }
    });

    // Voice 1 already idle by 1.5s; voice 2 releasing since 1.4s (still tailing); voice 3 cued to stop at 2.0s
    const v1 = poly.start(1.1, 60, 0.5, 0, 1);
    const v2 = poly.start(1.1, 64, 0.5, 0, 2);
    const v3 = poly.start(1.1, 67, 0.5, 0, 3);
    poly.stop(1.2, 60, 0, 1);
    poly.stop(1.4, 64, 0, 2);
    poly.stop(2.0, 67, 0, 3);

    // Omitting time defaults to context.currentTime (1.5s)
    context.currentTime = 1.5;
    poly[Stream.$stop]();
    is(poly.status, 'done');

    // Elapsed release (1.2s) and already-past release (1.4s <= 1.5s) stay untouched; future release (2.0s) is cut to 1.5s
    is(v1.releaseTime, 1.2);
    is(v2.releaseTime, 1.4);
    is(v3.releaseTime, 1.5);

    poly.destroy();
});
