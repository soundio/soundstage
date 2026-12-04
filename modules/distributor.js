
import { Consumer } from 'fn/stream/stream.js';

/**
Distributor(objects = [], defaultObject = null)

Stage-level event router. Receives pooled `Event` views, reads `event.target`,
and forwards `event` directly to the matching `StageObject` consumer:

```
Sequencer A --\                                       +--> defaultObject (target 0)
Sequencer B ---+--(event)--> Distributor --(event)--> +--> object[1]
Live MIDI  ---/              (event.target)           +--> object[2]
```

Targets are resolved lazily from `objects` (matching `object.id === target`)
and cached by target id. Target `0` resolves to `defaultObject` (typically the
root `Soundstage`). Cached entries self-invalidate via `object.done()` when a
target stops/destroys, picking up removed objects or recycled ids automatically.

Extends hot `Consumer` so stopping an upstream `Sequencer` never tears down the
`Distributor`.
**/


function resolveTarget(cache, objects, defaultObject, id, distributor) {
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

    // Guard against missing, destroyed, or self-recursive target
    if (!object || object === distributor || object.status === 'done') return;

    // When target stops/destroys make it evict itself from cache
    if (typeof object.done === 'function') {
        object.done(() => {
            if (cache[id] === object) cache[id] = undefined;
        });
    }

    // Cache and return target
    return cache[id] = object;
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
    Distributes `event` to the target object matching `event.target`.
    **/
    push(event) {
        const cache = this.#cache;

        // Read object id from event and look up cached target
        const id     = event.target;
        const target = cache[id] || resolveTarget(cache, this.objects, this.object, id, this);

        // Deliver event view to target object
        if (!target) {
            console.warn(`Distributor() object#${ id } not found - event ${ event } dropped`);
            return;
        }

        target.push(event);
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
