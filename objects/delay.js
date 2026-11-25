/**
Delay(transport, data)
Creates a delay node with configurable delay time.
**/

import NodeObject from '../modules/node-object.js';

const assign = Object.assign;

export default class Delay extends NodeObject {
    constructor(transport, data = {}) {
        // Extend data with defaults
        const options = assign({
            delayTime:    Delay.config.delayTime.default,
            maxDelayTime: Delay.config.delayTime.max
        }, data);

        // Create the DelayNode and pass it to NodeObject constructor
        const node = new DelayNode(transport.context, options);
        super(transport, options, node);
    }

    static config = {
        delayTime: { min: 0.001333333, max: 8, default: 0.2, law: 'log', unit: 's' }
    };
}
