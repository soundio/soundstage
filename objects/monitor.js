
import Stream      from 'fn/stream/stream.js';
import StageObject from '../modules/stage-object.js';

const define = Object.defineProperties;

class EventSplitter extends Stream {
    push(events) {
        let n = -1;
        while (++n < events.size) Stream.push(this, events.eventAt(n));
    }
}

export default class Monitor extends StageObject {
    constructor(transport, data) {
        // Provide a stream as an events property
        const events = new EventSplitter();

        // Initialise StageObject with 0 outputs
        super(transport, undefined, 0);

        // Events is a stream, not to be JSONified
        define(this, { events: { value: events }});
    }

    push(events) {
        this.events.push(events);
    }
}
