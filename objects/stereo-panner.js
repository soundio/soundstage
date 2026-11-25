/**
StereoPanner(transport, data)
Creates a stereo panner node with configurable pan position.
**/

import NodeObject from '../modules/node-object.js';

export default class StereoPanner extends NodeObject {
    constructor(transport, data = {}) {
        // Create the StereoPannerNode and pass it to NodeObject constructor
        super(transport, data, new StereoPannerNode(transport.context, data));
    }

    static config = {
        pan: { min: -1, max: 1, display: 'stereo-angle' }
    };
}
