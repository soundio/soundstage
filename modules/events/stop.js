import { TYPES } from 'sequence/modules/event/types.js';
import Event, { pool, free } from './event.js';
import StartEvent from './start.js';

const define = Object.defineProperties;

export default class StopEvent extends StartEvent {
    static [pool] = null;
    static [free] = null;

    toString(key = 0) {
        return `${ Event.prototype.toString.apply(this) } stop  ${ (this.spell(key).length === 2 ? ' ' : '') + this.spell(key) } ${ this.gain }`;
    }
}

define(StopEvent.prototype, {
    1:    { value: TYPES.stop },
    type: { value: 'stop' }
});
