
import Stream    from 'fn/stream/stream.js';
import { TYPES } from 'sequence/modules/event/types.js';
import Events    from './events.js';
import Event     from './events/event.js';


const BYTES   = Event.BYTES;
const BYTES16 = BYTES / 2;
const BYTES64 = BYTES / 8;


// Read internal note id byte (0..255) at buffer index
function idAt(events, index) {
    return events.u8[BYTES * index + 23];
}

// Read 16-bit type/address field at buffer index
function addressAt(events, index) {
    return events.u16[BYTES16 * index + 5];
}

// Return true when event at `a` should sort before event at `b` (time asc, stop before start)
function isBefore(events, a, b) {
    const ta = events.f64[BYTES64 * a];
    const tb = events.f64[BYTES64 * b];
    if (ta !== tb) return ta < tb;
    return addressAt(events, a) === TYPES.stop && addressAt(events, b) !== TYPES.stop;
}

// Swap two 24-byte event records in place via 64-bit integer lanes
function swap(events, a, b) {
    const u64 = events.u64;
    const a64 = BYTES64 * a;
    const b64 = BYTES64 * b;

    const w0 = u64[a64];
    const w1 = u64[a64 + 1];
    const w2 = u64[a64 + 2];

    u64[a64]     = u64[b64];
    u64[a64 + 1] = u64[b64 + 1];
    u64[a64 + 2] = u64[b64 + 2];

    u64[b64]     = w0;
    u64[b64 + 1] = w1;
    u64[b64 + 2] = w2;
}

// Remove record at `index` while preserving sorted order
function removeAt(events, index) {
    const last = events.size - 1;
    for (let i = index; i < last; i++) {
        events.copy(i + 1, i);
    }
    events.size = last;
}

// Copy an incoming event into `events` and bubble into sorted order
function insertSorted(events, source, sourceIndex) {
    let i = events.copyFrom(source, sourceIndex);
    while (i > 0 && isBefore(events, i, i - 1)) {
        swap(events, i, i - 1);
        i--;
    }
}


/**
FrameStream(context)

A hot `Stream` that buffers lookahead-scheduled Soundstage `Event`s (timestamped
in `AudioContext` seconds) and flushes them downstream on animation frames once
`event[0] <= context.currentTime`.

Handles mid-lookahead cancellation: if an id-addressed `stop` arrives at or
before a queued (not yet emitted) `start` with the same id, both are dropped
silently. Sleeps with zero frame callbacks whenever the queue is empty.

```js
polyphonic.output('monitor')
    .pipe(new FrameStream(stage.context))
    .pipe(keyboard);
```
**/

export default class FrameStream extends Stream {
    #context;
    #events = new Events();
    #rafId  = 0;
    #tick;

    constructor(context) {
        super();
        // Accept an AudioContext directly, or a Transport/Soundstage carrying .context
        this.#context = context && context.context ? context.context : context;
        this.#tick    = () => {
            this.#rafId = 0;
            this.flush();
        };
    }

    // Schedule the next animation frame when queued events remain
    #schedule() {
        if (this.#rafId || !this.#events.size) return;
        if (typeof globalThis.requestAnimationFrame === 'function') {
            this.#rafId = globalThis.requestAnimationFrame(this.#tick);
        }
    }

    /**
    .push(event)
    Copies a pooled Soundstage `Event` into the lookahead queue, resolving any
    id-addressed stop cancellations or stop-time rescheduling, and cues the
    animation-frame loop.
    **/
    push(event) {
        // Ignore events when stopped or when no downstream consumer is attached
        if (this.status === 'done' || !this[0]) return;
        if (!event || !event.events || event.index < 0) return;

        const queue = this.#events;
        const time  = event[0];
        const type  = event[1];
        const id    = idAt(event.events, event.index);

        // Reconcile id-addressed stops against queued starts/stops for the same note id
        if (type === TYPES.stop && id) {
            for (let i = 0; i < queue.size; i++) {
                if (idAt(queue, i) !== id) continue;
                const addr = addressAt(queue, i);

                // Stop arrived at or before an un-emitted start: cancel both silently
                if (addr === TYPES.start && queue.f64[BYTES64 * i] >= time) {
                    removeAt(queue, i);
                    // Remove any later queued stop for this same cancelled note id
                    for (let j = queue.size - 1; j >= 0; j--) {
                        if (idAt(queue, j) === id && addressAt(queue, j) === TYPES.stop) {
                            removeAt(queue, j);
                        }
                    }
                    return;
                }
            }

            // Replace a later queued stop for the same id, or ignore a later duplicate
            for (let i = 0; i < queue.size; i++) {
                if (idAt(queue, i) !== id || addressAt(queue, i) !== TYPES.stop) continue;
                if (queue.f64[BYTES64 * i] <= time) return;
                removeAt(queue, i);
                break;
            }
        }

        // Insert 24-byte copy in chronological order and wake the rAF loop
        insertSorted(queue, event.events, event.index);
        this.#schedule();
    }

    /**
    .flush(time = context.currentTime)
    Emits all queued events whose timestamp is at or before `time`, compacts the
    remaining future queue, and re-schedules an animation frame if any remain.
    **/
    flush(time = this.#context ? this.#context.currentTime : Infinity) {
        const queue = this.#events;
        if (!queue.size) return this;

        // Find split index where queued events cross `time`
        let split = 0;
        while (split < queue.size && queue.f64[BYTES64 * split] <= time) {
            split++;
        }

        // Emit due events synchronously, releasing each pooled Event view right after push
        for (let i = 0; i < split; i++) {
            if (this.status === 'done' || i >= queue.size) break;
            const ev = queue.at(i);
            Stream.push(this, ev);
            ev.release();
        }

        // Compact remaining future events to the front of the buffer
        if (split > 0 && queue.size >= split) {
            const remaining = queue.size - split;
            for (let i = 0; i < remaining; i++) {
                queue.copy(split + i, i);
            }
            queue.size = remaining;
        }

        // Keep ticking only while future events remain in the lookahead queue
        this.#schedule();
        return this;
    }

    /**
    .pending
    Number of lookahead events currently buffered awaiting their frame time.
    **/
    get pending() {
        return this.#events.size;
    }

    /**
    .stop()
    Cancels any pending animation frame, drops buffered lookahead events, and
    stops the stream.
    **/
    stop() {
        if (this.#rafId && typeof globalThis.cancelAnimationFrame === 'function') {
            globalThis.cancelAnimationFrame(this.#rafId);
            this.#rafId = 0;
        }
        this.#events.size = 0;
        return super.stop();
    }
}
