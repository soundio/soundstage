
/**
Flanger(context, settings)

```
const flanger = stage.createNode('flanger', {
    delay:
    depth:
    feedback:
    frequency:
    type:
    dry:
    wet:
});
```

Creates a modulation delay effect, or 'flanger'.
**/

/**
.delay
Base delay for the modulation.
**/

/**
.depth
Modulation depth.
**/

/**
.feedback
Signal gain to feed back into the modulator.
**/

/**
.frequency
Modulation frequency.
**/

/**
.dry
AudioParam controlling dry gain.
**/

/**
.wet
AudioParam controlling effect gain.
**/

import { connect } from '../modules/connect.js';

const define = Object.defineProperties;

export default class Flanger extends GainNode {
    #osc;
    #output;
    #sources;
    #nodes;

    constructor(context, settings = {}) {
        super(context, settings.gain !== undefined ? { gain: settings.gain } : undefined);

        // Stereo split/merge and delay lines
        const splitter   = new ChannelSplitterNode(context, { numberOfOutputs: 2 });
        const fbMerger   = new ChannelMergerNode(context, { numberOfInputs: 2 });
        const fbSplitter = new ChannelSplitterNode(context, { numberOfOutputs: 2 });
        const fb         = new GainNode(context, { channelCount: 2, gain: settings.feedback ?? 0.0625 });
        const ldelay     = new DelayNode(context, { channelCount: 1, maxDelayTime: 4 });
        const rdelay     = new DelayNode(context, { channelCount: 1, maxDelayTime: 4 });
        const merger     = new ChannelMergerNode(context, { numberOfInputs: 2 });

        // LFO and opposing-phase stereo depth modulation
        const osc      = this.#osc = new OscillatorNode(context, {
            type:      settings.type      ?? 'triangle',
            frequency: settings.frequency ?? 0.333333333
        });
        const ldepth   = new GainNode(context, { channelCount: 1, channelCountMode: 'explicit', gain: 0 });
        const rdepth   = new GainNode(context, { channelCount: 1, channelCountMode: 'explicit', gain: 0 });
        const depth    = new ConstantSourceNode(context, { offset: settings.depth ?? 0.0015609922621756954 });
        const delay    = new ConstantSourceNode(context, { offset: settings.delay ?? 0.012 });
        const inverter = new GainNode(context, { channelCount: 1, channelCountMode: 'explicit', gain: -1 });

        // Wet/dry mix and output bus
        const wet    = new GainNode(context, { channelCount: 2, gain: 0 });
        const dry    = new GainNode(context, { channelCount: 2, gain: 1 });
        const mix    = new ConstantSourceNode(context, { offset: settings.mix ?? 0.5 });
        const invmix = new GainNode(context, { gain: -1 });
        const output = this.#output = new GainNode(context, { channelCount: 2, gain: 1 });

        this.#sources = [osc, depth, delay, mix];
        this.#nodes   = [
            splitter, fbMerger, fbSplitter, fb, ldelay, rdelay, merger,
            osc, ldepth, rdepth, depth, delay, inverter, wet, dry, mix, invmix, output
        ];

        // Wire input (this GainNode) to splitter and dry path
        AudioNode.prototype.connect.call(this, splitter);
        AudioNode.prototype.connect.call(this, dry);

        // Wire dry and wet output paths
        connect(dry, output);
        connect(merger, wet, output);

        // Wire left and right delay lines -> stereo merger
        connect(splitter, 0, ldelay, 0, 0, merger);
        connect(splitter, 1, rdelay, 0, 1, merger);

        // Wire cross-channel (ping-pong) feedback loop
        connect(ldelay, 0, 0, fbMerger);
        connect(rdelay, 0, 1, fbMerger);
        connect(fbMerger, fb, fbSplitter);
        connect(fbSplitter, 1, ldelay);
        connect(fbSplitter, 0, rdelay);

        // Wire LFO modulation -> opposing-phase left/right delayTime
        connect(osc, ldepth, ldelay.delayTime);
        connect(osc, rdepth, rdelay.delayTime);
        connect(depth, ldepth.gain);
        connect(depth, inverter, rdepth.gain);

        // Wire base delay time -> both delay lines
        connect(delay, ldelay.delayTime);
        connect(delay, rdelay.delayTime);

        // Wire mix control -> wet.gain (+) and dry.gain (-)
        connect(mix, wet.gain);
        connect(mix, invmix, dry.gain);

        // Expose flanger AudioParams directly on this node
        define(this, {
            frequency: { value: osc.frequency, enumerable: true },
            feedback:  { value: fb.gain,       enumerable: true },
            depth:     { value: depth.offset,  enumerable: true },
            delay:     { value: delay.offset,  enumerable: true },
            mix:       { value: mix.offset,    enumerable: true }
        });

        // Start LFO and control constants
        const now = context.currentTime;
        osc.start(now);
        depth.start(now);
        delay.start(now);
        mix.start(now);
    }

    get type()      { return this.#osc.type; }
    set type(value) { this.#osc.type = value; }

    connect() {
        return this.#output.connect.apply(this.#output, arguments);
    }

    disconnect() {
        return this.#output.disconnect.apply(this.#output, arguments);
    }

    destroy() {
        AudioNode.prototype.disconnect.call(this);
        for (let i = 0; i < this.#sources.length; i++) this.#sources[i].stop();
        for (let i = 0; i < this.#nodes.length; i++)   this.#nodes[i].disconnect();
        this.#sources.length = 0;
        this.#nodes.length   = 0;
        return this;
    }
}

define(Flanger.prototype, {
    type: { enumerable: true }
});
