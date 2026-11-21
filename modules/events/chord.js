
import Event, { pool, free } from './event.js';

const BYTES32 = Event.BYTES / 4;

export default class ChordEvent extends Event {
    static [pool] = null;
    static [free] = null;

    get pitch() {
        const { events, index } = this;
        return events.f32[BYTES32 * index + 3];
    }

    set pitch(pitch) {
        const { events, index } = this;
        events.f32[BYTES32 * index + 3] = pitch;
    }

    get hsid() {
        const { events, index } = this;
        return events.u32[BYTES32 * index + 4];
    }

    set hsid(hsid) {
        const { events, index } = this;
        events.u32[BYTES32 * index + 4] = hsid;
    }

    get duration() {
        const { events, index } = this;
        return events.f32[BYTES32 * index + 5];
    }

    set duration(duration) {
        const { events, index } = this;
        events.f32[BYTES32 * index + 5] = duration;
    }
}
