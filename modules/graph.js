
/**
Graph(context, graph, settings)

`Graph` constructs an AudioNode-like object from a graph of child nodes.
It may be used as a constructor or as a mixin. In Soundstage it is used to
help compose nodes.

```
const graph = new Graph(context, {
    nodes: {
        id: { type: 'string', data: {} }
    },

    connections: [
        ['source', 'filter', 'gain', 'output'],
        ['envelope', 'gain.gain'],
        ['splitter', 1, 'gain', 0, 1, 'merger']
    ]
});
```

`nodes` maps arbitrary string ids to `{ type, data }` child node definitions,
where `type` is any Soundstage registered node type and `data` is its settings
object.

`connections` is an array of chains matching `connect(source, [o, [i,]] target, ...)`.
String entries resolve to child nodes (`'id'`) or child `AudioParam`s
(`'id.param'`); numeric entries pass through as channel indices.

When `Graph` is mixed into an `AudioNode` subclass, the special id `'this'`
refers to the subclassed node itself (bypassing `Graph.prototype.connect`).

The child node with id `'output'` is used as the graph's output by `.connect()`
and `.disconnect()`.
**/

import id              from 'fn/id.js';
import { connect }     from './connect.js';
import { create }      from './nodes.js';
import { isAudioParam } from './param.js';


function resolveItem(nodes, item) {
    // Channel index numbers pass straight through to connect()
    if (typeof item === 'number') return item;

    const i = item.indexOf('.');
    // Plain node id
    if (i === -1) {
        if (!(item in nodes)) throw new Error(`Graph: node "${ item }" not found`);
        return nodes[item];
    }

    // Dotted AudioParam / property path e.g. 'gain.gain', 'source.detune'
    const id   = item.slice(0, i);
    const prop = item.slice(i + 1);
    const node = nodes[id];
    if (!node) throw new Error(`Graph: node "${ id }" not found`);
    if (!(prop in node)) throw new Error(`Graph: property "${ item }" not found`);
    return node[prop];
}

function connectChain(nodes, chain) {
    const items = chain.map((item) => resolveItem(nodes, item));

    // When a chain starts with 'this', Graph overrides .connect() to point at
    // #nodes.output, so route the first hop through AudioNode.prototype.connect
    if (chain[0] === 'this') {
        const self = items[0];
        items[0] = {
            connect() { return AudioNode.prototype.connect.apply(self, arguments); }
        };
    }

    return connect(...items);
}

function disconnectNode(node) {
    node.disconnect && node.disconnect();
}

export default class Graph extends id {
    #nodes;

    constructor(context, graph, settings, object) {
        /*if (window.DEBUG && !(graph && graph.nodes)) {
            throw new Error('Graph() called with no graph definition object');
        }*/

        // Allow graph to be used as a mixin
        super(object);

        // It may be, for the time being, that an object inherits from Graph but
        // does not declare a graph, as it implements it's own nodes.
        if (!graph || !graph.nodes) {
            this.#nodes = {};
            return;
        }

        // Create nodes
        this.#nodes = Object
        .entries(graph.nodes)
        .reduce((nodes, [id, { type, data }]) => {
            nodes[id] = create(context, type, data);
            return nodes;
        }, this instanceof AudioNode ? { this: this } : {});

        // Connect node chains
        if (graph.connections) {
            const connections = graph.connections;
            for (let n = 0; n < connections.length; n++) {
                connectChain(this.#nodes, connections[n]);
            }
        }

        // Update param and property values from settings
        let name;
        for (name in settings) {
            if (isAudioParam(this[name])) {
                this[name].value = settings[name];
            }
            else {
                this[name] = settings[name];
            }
        }
    }

    /**
    .connect(target)
    .connect(target, output, input)
    Connect node to `target`.
    **/
    connect() {
        const output = this.#nodes.output;
        return output.connect.apply(output, arguments);
    }

    /**
    .disconnect(target)
    Disconnect `target` from node.
    **/
    disconnect() {
        const output = this.#nodes.output;
        return output.disconnect.apply(output, arguments);
    }

    /**
    .destroy()
    Disconnects all nodes in the graph.
    **/
    destroy() {
        Object.values(this.#nodes).forEach(disconnectNode);
        return this;
    }

    /**
    Graph.get(object, id)
    Access node with `id` in `object` that has a node graph.
    **/
    static get(object, id) {
        return object.#nodes && object.#nodes[id];
    }
}
