
/**
Monophonic(context, data)

```
const voice = new Monophonic(context, {
    nodes: { ... },
    connections: [ ... ]
});
```

A voice is an arbitrary graph of nodes used as a monophonic sound generator.
Monophonics are normally created and started on the fly by a polyphonic
instrument, but may also be used directly as a monophonic source.
**/

import Graph    from '../modules/graph.js';
import Playable from '../modules/playable.js';


const assign = Object.assign;
const define = Object.defineProperties;

// Optional passive summing buses created only when referenced by voice connections
const shellNodes = {
    detune:     { type: 'gain', data: { gain: 1, channelCount: 1 } },
    modulation: { type: 'gain', data: { gain: 1, channelCount: 1 } },
    output:     { type: 'gain', data: { gain: 1 } }
};

function usesBus(connections, name) {
    if (!connections) return false;
    for (let i = 0; i < connections.length; i++) {
        const chain = connections[i];
        for (let j = 0; j < chain.length; j++) {
            const item = chain[j];
            if (item === name || (typeof item === 'string' && item.startsWith(name + '.'))) {
                return true;
            }
        }
    }
    return false;
}

export const defaults = {
    nodes: {
        source: { type: 'sample', data: {} }
    },

    connections: [
        ['source', 'output'],
        ['detune', 'source.detune']
    ]
};


export default class Monophonic extends Graph {
    #playables = [];

    constructor(context, data = defaults) {
        // Always include output; only allocate detune/modulation buses if voice connections use them
        const nodes = assign({}, data.nodes);
        if (usesBus(data.connections, 'detune'))     nodes.detune     = shellNodes.detune;
        if (usesBus(data.connections, 'modulation')) nodes.modulation = shellNodes.modulation;
        nodes.output = shellNodes.output;

        super(context, {
            nodes,
            connections: data.connections
        });

        // Mix in Playable (.context, .startTime, .stopTime, .status)
        new Playable(context, this);

        // Expose only the passive summing buses this voice actually uses
        this.detune     = Graph.get(this, 'detune');
        this.modulation = Graph.get(this, 'modulation');

        // Collect Playable child nodes from voice definition for start/stop delegation
        if (data.nodes) {
            for (const id in data.nodes) {
                if (id in shellNodes) {
                    if (globalThis.DEBUG) console.warn('Monophonic voice node id "' + id + '" is reserved');
                    continue;
                }
                const node = Graph.get(this, id);
                if (node instanceof Playable) this.#playables.push(node);
            }
        }
    }

    /**
    .get(id)
    Returns a node from the voice graph by its `id`.
    **/
    get(id) {
        return Graph.get(this, id);
    }

    /**
    .start(time, note = 60, gain = 1, offset = 0)
    Starts all `Playable` nodes in the voice graph at `time`. Returns `this`.
    **/
    start(time, note = 60, gain = 1, offset = 0) {
        // Update .startTime and invalidate .status
        Playable.prototype.start.call(this, time);
        this.releaseTime = undefined;

        // Delegate start to every Playable child node in the voice graph
        const playables = this.#playables;
        for (let i = 0; i < playables.length; i++) {
            playables[i].start(this.startTime, note, gain, offset);
        }

        return this;
    }

    /**
    .stop(time)
    Stops all `Playable` nodes in the voice graph and advances `.stopTime` to
    cover the longest child release tail. When `time <= .startTime`, forwards
    the unclamped time so cued children cancel silently without a release tail.
    Returns `this`.
    **/
    stop(time = this.context.currentTime) {
        // Ignore late stop when voice was already choked or stopped at an earlier time
        if (this.releaseTime !== undefined && time >= this.releaseTime) return this;

        // Forward unclamped time so cued children can cancel when time <= startTime
        const playables = this.#playables;

        // Let stopTime wait for the release tail of notes
        this.releaseTime = time > this.startTime ?
            time :
            this.startTime ;

        let stopTime = this.releaseTime;

        for (let i = 0; i < playables.length; i++) {
            const node = playables[i];
            // Stop the note at time
            node.stop(time);
            // Track end of release with stopTime
            if (node.stopTime > stopTime) stopTime = node.stopTime;
        }

        // Update .stopTime and StatusSignal once with the full release tail end
        Playable.prototype.stop.call(this, stopTime);
        return this;
    }

    /**
    .choke(time)
    Silences all `Playable` child nodes by `time` (using a short anti-click fade
    when room allows) so this voice can be stolen and reused without overlapping
    sources. Returns `this`.
    **/
    choke(time = this.context.currentTime) {
        if (this.startTime === undefined) return this;

        const now = this.context.currentTime;
        const at  = time > now ? time : now;

        // Already scheduled to end by choke time: leave existing release intact
        if (this.stopTime !== undefined && this.stopTime <= at) return this;

        // Delegate choke to each Playable child (falling back to .stop() for custom nodes)
        const playables = this.#playables;
        for (let i = 0; i < playables.length; i++) {
            const node = playables[i];
            if (typeof node.choke === 'function') node.choke(at);
            else if (node.status !== 'idle')      node.stop(at);
        }

        // Record choked stopTime (clamped to startTime when cancelled before onset)
        const stopTime = at > this.startTime ? at : this.startTime;
        if (this.releaseTime === undefined || stopTime < this.releaseTime) {
            this.releaseTime = stopTime;
        }
        Playable.prototype.stop.call(this, stopTime);
        return this;
    }

    destroy() {
        this.#playables.length = 0;
        this.id          = 0;
        this.name        = undefined;
        this.releaseTime = undefined;
        // Resets .startTime and .stopTime
        Playable.reset(this);
        return super.destroy();
    }

    /**
    Monophonic.reset(node)
    Resets a pooled voice and its `Playable` child nodes back to idle state,
    delegating to each child constructor's static `.reset()` when defined.
    **/
    static reset(node) {
        Playable.reset(node);
        node.id          = 0;
        node.name        = undefined;
        node.releaseTime = undefined;

        // Reset each Playable child node via its own static reset() when available
        const playables = node.#playables;
        for (let i = 0; i < playables.length; i++) {
            const child = playables[i];
            const Ctor  = child.constructor;
            if (typeof Ctor.reset === 'function') Ctor.reset(child);
            else Playable.reset(child);
        }

        return node;
    }

    static isIdle(node) {
        return Playable.isIdle(node);
    }
}

define(Monophonic.prototype, {
    status: Object.getOwnPropertyDescriptor(Playable.prototype, 'status')
});
