
/**
Subtract1(context)
**/

export default class Subtract1 extends GainNode {
    #output;

    constructor(context) {
        super(context, { gain: 32 });

        // Wire input (this GainNode) -> wave shaper subtracting 1
        this.#output = new WaveShaperNode(context, { curve: new Float32Array([-33, 31]) });
        AudioNode.prototype.connect.call(this, this.#output);
    }

    connect() {
        return this.#output.connect.apply(this.#output, arguments);
    }

    disconnect() {
        return this.#output.disconnect.apply(this.#output, arguments);
    }

    destroy() {
        AudioNode.prototype.disconnect.call(this);
        this.#output.disconnect();
        return this;
    }
}
