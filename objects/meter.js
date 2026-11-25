/**
Meter(transport, data)
Creates a meter object that analyzes audio levels.
**/

import NodeObject  from '../modules/node-object.js';
import MeterNode   from '../nodes/meter.js';

export default class Meter extends NodeObject {
    constructor(transport, data = {}) {
        const node = new MeterNode(transport.context, data);
        super(transport, data, node, 0, 0);
    }

    getChannelLevels(n) {
        return this.node.getChannelLevels(n);
    }

    resetHolds() {
        this.node.resetHolds();
    }

    static preload = MeterNode.preload;
}
