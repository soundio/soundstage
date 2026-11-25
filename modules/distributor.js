
import { Consumer } from 'fn/stream/stream.js';

/**
Distributor(objects = [], defaultObject = null)

Stage-level event router. Receives pooled `Event` views, reads `event.target`,
and forwards `event` to the matching object's default input (`object.input(0)`):

```
Sequencer A --\                                       +--> defaultObject.input(0) (target 0)
Sequencer B ---+--(event)--> Distributor --(event)--> +--> object[1].input(0)
Live MIDI  ---/              (event.target)           +--> object[2].input(0)
```

Targets are resolved lazily from `objects` (matching `object.id === target`)
and cached by target id. Target `0` resolves to `defaultObject` (typically the
root `Soundstage`). Cached entries self-invalidate via `input.done()` when an
input stops, picking up removed objects or recycled ids automatically.

Extends hot `Consumer` so stopping an upstream `Sequencer` never tears down the
`Distributor`.
**/


function resolveInput(cache, objects, defaultObject, id, distributor) {
    let object;

    // Target 0 addresses the stage itself (defaultObject)
    if (id === 0) {
        object = defaultObject;
    }
    else {
        let n = -1;
        while (++n < objects.length) if (objects[n].id === id) {
            object = objects[n];
            break;
        }
    }

    if (!object || typeof object.input !== 'function') return;

    const input = object.input(0);

    // Guard against missing input or self-recursion when stage.input(0) === distributor
    if (!input || input === distributor) return;

    // When input stops make it remove itself
    if (typeof input.done === 'function') {
        input.done(() => {
            if (cache[id] === input) cache[id] = undefined;
        });
    }

    // Cache and return input
    return cache[id] = input;
}

export default class Distributor extends Consumer {
    #cache = {};

    constructor(objects, defaultObject) {
        super();
        this.objects = objects || [];
        this.object  = defaultObject || null;
    }

    static from(objects, stage) {
        return new Distributor(objects, stage);
    }

    /**
    .push(event)
    Distributes `event` to the object input matching `event.target`.
    **/
    push(event) {
        const cache = this.#cache;

        // Read object id from event and look up cached input
        const id    = event.target;
        const input = cache[id] || resolveInput(cache, this.objects, this.object, id, this);

        // Deliver event view to target input
        if (!input) {
            console.warn(`Distributor() object#${ id } input not found - event ${ event } dropped`);
            return;
        }

        input.push(event);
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
