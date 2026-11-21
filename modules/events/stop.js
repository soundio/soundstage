import { pool, free } from './event.js';
import StartEvent     from './start.js';

export default class StopEvent extends StartEvent {
    static [pool] = null;
    static [free] = null;
}
