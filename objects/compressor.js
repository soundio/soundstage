/**
Compressor(transport, data)
Creates a dynamics compressor node with configurable compression parameters.
**/

import NodeObject from '../modules/node-object.js';
import DynamicsProcessor from '../nodes/compressor.js';

export default class Compressor extends NodeObject {
    constructor(transport, data = {}) {
        // For backward compatibility, if using default compressor params,
        // use the native DynamicsCompressorNode
        if (!data.character && !data.mode && 
            !data.detectionMode && !data.sidechainExternal) {
            const node = new DynamicsCompressorNode(transport.context, data);
            super(transport, data, node);
            return;
        }
        
        // Otherwise, create our custom DynamicsProcessor node
        const node = new DynamicsProcessor(transport.context, data);
        super(transport, data, node);
    }

    static preload = DynamicsProcessor.preload;
    static config = DynamicsProcessor.config;
}