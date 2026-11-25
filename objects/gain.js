/**
Gain(transport, data)
Creates a gain node with configurable level.
**/

import toGain     from 'fn/to-gain.js';
import NodeObject from '../modules/node-object.js';

export default class Gain extends NodeObject {
    constructor(transport, data = {}) {
        super(transport, data, new GainNode(transport.context, data));
    }

    static config = {
        gain: { min: 0, max: toGain(6), law: 'log-36db', display: 'db', unit: 'dB' }
    };
}

