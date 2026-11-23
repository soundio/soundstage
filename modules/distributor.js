
import { Consumer } from 'fn/stream/stream.js';
import Event        from './events/event.js';

/**
Distributor(events, objects = [], defaultObject = null)

Stage-level event router. Receives integer slot indices `i` into a shared
24-byte `Events` buffer, reads `u16 target` from slot `i`, and forwards `i` to
the matching object's default input (`object.input(0)`):

```
Sequencer A --\                                   +--> (target 0: deferred)
Sequencer B ---+--(i)--> Distributor --(i)--> ----+--> object[1].input(0)
Live MIDI  ---/          (u16 target)             +--> object[2].input(0)
```

Targets are resolved lazily from `objects` (matching `object.id === target`)
and cached by target id. Cached entries self-invalidate via `input.done()`
when an input stops, picking up removed objects or recycled ids automatically.

Extends hot `Consumer` so stopping an upstream `Sequencer` never tears down the
`Distributor`.
**/


const BYTES16 = Event.BYTES / 2;


function resolveInput(cache, objects, id) {
    let n = -1;
    let object;
    while (++n < objects.length) if (objects[n].id === id) {
        object = objects[n];
        break;
    }

    if (!object) return;

    const input = object.input(0);

    if (!input) return;

    // When input stops make it remove itself
    input.done(() => {
        if (cache[id] === input) cache[id] = undefined;
    });

    // Cache and return input
    return cache[id] = input;
}

export default class Distributor extends Consumer {
    #cache = {};
    #events;

    constructor(events, objects, defaultObject) {
        super();

        // Guard: an Events buffer is mandatory
        if (!events || !events.u16) {
            throw new Error('Distributor() requires an Events buffer');
        }

        this.#events = events;
        this.objects = objects || [];
        this.object  = defaultObject || null;
    }

    static from(events, objects, stage) {
        return new Distributor(events, objects, stage);
    }

    /**
    .push(index)
    Distributes event `index` of the master events buffer to the object input
    matching its target id.
    **/
    push(index) {
        const cache  = this.#cache;
        const events = this.#events;

        // Read object id from event and look up cached input
        const id = events.u16[BYTES16 * index + 4];
        if (id === 0) {
            console.log(`TODO! Distributor: wire up target 0`);
            return;
        }

        const input = cache[id] || resolveInput(cache, this.objects, id);

        // Deliver slot index to target input
        if (!input) {
            const view = events.at(index);
            console.warn(`Distributor() object#${ id } input not found - event ${ view } dropped`);
            view.release();
            return;
        }

        input.push(index);
    }

    /**
    .clear()
    Clears the cached target-to-input lookup table.
    **/
    clear() {
        // Drop all cached target routes
        this.#cache = {};
        return this;
    }

    /**
    .stop()
    Clears cached routes and stops the distributor stream.
    **/
    stop() {
        // Drop cached routes before tearing down stream
        this.#cache = {};
        return super.stop();
    }
}
