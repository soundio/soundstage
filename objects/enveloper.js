/**
Enveloper(transport, data)
Creates an envelope follower that tracks the amplitude envelope of an audio signal.
**/

import NodeObject from '../modules/node-object.js';
import EnveloperNode from '../nodes/enveloper.js';

export default class Enveloper extends NodeObject {
    constructor(transport, data = {}) {
        const node = new EnveloperNode(transport.context, data);
        super(transport, data, node);
    }

    static preload = EnveloperNode.preload;
    static config  = EnveloperNode.config;
}
