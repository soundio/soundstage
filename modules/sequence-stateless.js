
/*
PRELIMINARY / EXPERIMENTAL. Not yet wired into Sequencer.

A stateless window-query scheduler. On every frame it asks the source data
"which events fall in [b1, b2)?" afresh, so live edits to the data are never
missed, and keeps no cursor between frames.

Mutability contract
- Source events (`sequence.events`) are IMMUTABLE as far as playback is
  concerned. They are only ever read.
- Every event that is to be emitted is COPIED into a reused working buffer
  (`#buffer`) and all transforms – nested sequence transforms, rates, beat to
  time conversion – are applied to that copy, in place.
- The working buffer is pushed to `target.push(buffer)`. Consumers may mutate
  it further but must consume it synchronously: it is overwritten next frame.

Copying ≠ allocating. Per event we copy 4 numbers into a preallocated
Float64Array. Nothing is allocated per event or per frame, except when the
buffer must grow, which doubles it and is rare.

Data model
- A sequence record is `{ events, instances }`.
- `events` is a Float64Array or Events of stride 4, sorted by beat:
  `[beat, address, value1, value2]`.
- Rate events (name 'rate') are internal: they shape the sequence's beat to
  location mapping and are not emitted.
- Sequence events (name 'sequence') are internal instructions and are not
  emitted. They are encoded `[beat, address, instance, duration]`, where
  `instance` indexes the side table `record.instances`. `duration` may be
  `Infinity` for a nested sequence that is still open (eg. being recorded).
- `record.instances[n]` is `{ sequence, transform, target }`: `sequence` is
  the child record, `transform` is a flat array of numeric transform
  instructions `[id, param, (param), id, param, ...]` (ids as registered in
  sequence/modules/transform.js), and `target` is a route that is given to
  child events that have no route of their own.

Caches derived from events (rates, list of sequence events) are rebuilt when
`events.version` changes. Code that edits events must bump `events.version`.

Beat spaces
Each level reads its own events in its own beats, appends them to the buffer,
then converts everything it (and its descendants) appended to its own
location via its rates. A parent then brings child-location values into its
own beat space by applying the instance transform and adding the sequence
event's start beat. The root's location is relative to `.startLocation`, and
is finally converted to context time by the transport.
*/

import { beatAtLocation, locationAtBeat } from 'sequence/modules/location.js';
import Events, { indexAtBeat, toNameNumber, toTypeNumber, toRoute } from './events.js';
import { NAMEBITS, TYPEBITS } from './events/address.js';


const SIZE       = Events.SIZE;
const NAME       = Events.NAMENUMBERS;
const TYPE       = Events.TYPENUMBERS;
// Multiplier that places a route above the name and type bits. Multiply rather
// than shift: routes may exceed 32-bit integer range.
const ROUTE      = Math.pow(2, NAMEBITS + TYPEBITS);
const MAXDEPTH   = 16;
const nothing    = [];
const caches     = new WeakMap();


/* Transforms

Typed-array flavours of the transforms in sequence/modules/transform/, keyed by
the ids assigned there (identity 0, displace 1, rate 2, transpose 3, gain 4,
swing 5). Each transform is split into:
- beat(beat, p1, p2)       forward transform of a beat
- unbeat(beat, p1, p2)     inverse of beat(), used to map frame windows into
                           child beats – MUST be monotonically increasing
- value(buffer, i, p1, p2) transform of non-beat values of event at buffer[i]

TODO: these belong in sequence/, alongside their object counterparts, so that
the two cannot drift apart.
*/

const id = (beat) => beat;
const noop = () => {};

const TRANSFORMS = {
    // identity
    0: { params: 0, beat: id, unbeat: id, value: noop },

    // displace
    1: {
        params: 1,
        beat:   (beat, n) => beat + n,
        unbeat: (beat, n) => beat - n,
        value:  noop
    },

    // rate
    2: {
        params: 1,
        beat:   (beat, rate) => beat / rate,
        unbeat: (beat, rate) => beat * rate,
        // TODO: durations of target/curve param events should be scaled too
        value:  noop
    },

    // transpose
    3: {
        params: 1,
        beat:   id,
        unbeat: id,
        value:  (buffer, i, n) => {
            const name = toNameNumber(buffer[i + 1]);
            if (name === NAME.start || name === NAME.stop) buffer[i + 2] += n;
        }
    },

    // gain
    4: {
        params: 1,
        beat:   id,
        unbeat: id,
        value:  (buffer, i, gain) => {
            if (toNameNumber(buffer[i + 1]) === NAME.start) buffer[i + 3] *= gain;
        }
    },

    // swing
    5: {
        params: 2,
        beat:   () => { throw new Error('Stateless sequence swing transform not implemented'); },
        unbeat: () => { throw new Error('Stateless sequence swing transform not implemented'); },
        value:  noop
    }
};

function getTransform(id) {
    const transform = TRANSFORMS[id];
    if (!transform) throw new Error('Stateless sequence transform id ' + id + ' not supported');
    return transform;
}

function applyTransform(instructions, buffer, i) {
    let k = 0, transform, p1, p2;
    while (k < instructions.length) {
        transform = getTransform(instructions[k]);
        // Reading p2 for a 1-parameter transform reads the next id, which is
        // harmless and keeps the calls monomorphic
        p1 = instructions[k + 1];
        p2 = instructions[k + 2];
        buffer[i] = transform.beat(buffer[i], p1, p2);
        transform.value(buffer, i, p1, p2);
        k += 1 + transform.params;
    }
}

function unapplyBeat(instructions, beat, k = 0) {
    if (k >= instructions.length) return beat;
    const transform = getTransform(instructions[k]);
    // Unapply later transforms first
    beat = unapplyBeat(instructions, beat, k + 1 + transform.params);
    return transform.unbeat(beat, instructions[k + 1], instructions[k + 2]);
}


/* Caches

Derived data, rebuilt only when events.version changes.
TODO: rates should be built by the same code as SequenceIterator's
readRateEvents(), which handles hold and target-to-target curves. Export it
from sequence/.
*/

function getCache(record) {
    const events  = record.events;
    const version = events.version || 0;
    let cache = caches.get(events);

    if (cache && cache.version === version) return cache;

    if (!cache) {
        cache = { version, rates: [], children: [] };
        caches.set(events, cache);
    }

    const { rates, children } = cache;
    cache.version   = version;
    rates.length    = 0;
    children.length = 0;
    rates.push(0, TYPE.set, 1, 0);

    let i = 0, name;
    while (i < events.length) {
        name = toNameNumber(events[i + 1]);

        if (name === NAME.rate) {
            // A rate event at beat 0 replaces the default rate
            if (events[i] === 0 && rates.length === 4) {
                rates[1] = toTypeNumber(events[i + 1]);
                rates[2] = events[i + 2];
                rates[3] = events[i + 3];
            }
            else {
                rates.push(events[i], toTypeNumber(events[i + 1]), events[i + 2], events[i + 3]);
            }
        }
        else if (name === NAME.sequence) {
            children.push(i);
        }

        i += SIZE;
    }

    return cache;
}


/* Sorting

Each nesting level appends a run of sorted events, so the buffer is a few
sorted runs – insertion sort is cheap on nearly sorted data, and stable, which
preserves the order of same-beat events.
*/

function sortByBeat(buffer) {
    let i = SIZE, j, a, b, c, d;
    while (i < buffer.length) {
        if (buffer[i - SIZE] > buffer[i]) {
            a = buffer[i];
            b = buffer[i + 1];
            c = buffer[i + 2];
            d = buffer[i + 3];
            j = i - SIZE;
            while (j >= 0 && buffer[j] > a) {
                buffer[j + SIZE]     = buffer[j];
                buffer[j + SIZE + 1] = buffer[j + 1];
                buffer[j + SIZE + 2] = buffer[j + 2];
                buffer[j + SIZE + 3] = buffer[j + 3];
                j -= SIZE;
            }
            buffer[j + SIZE]     = a;
            buffer[j + SIZE + 1] = b;
            buffer[j + SIZE + 2] = c;
            buffer[j + SIZE + 3] = d;
        }
        i += SIZE;
    }
}


/**
StatelessSequence(transport, sequence, target)
Schedules events from `sequence`, a record `{ events, instances }`, pushing a
buffer of events, with context times in place of beats, to `target.push()`
once per frame.
**/

export default class StatelessSequence {
    // Note new Events(n) has length n – Events.from([], size) has length 0
    #buffer = Events.from([], 32);
    #consumer;

    startLocation = undefined;
    stopLocation  = Infinity;

    /**
    .horizon
    Transport location up to which events have been handed to `target`. Live
    edits behind the horizon are not scheduled by this sequence – which is
    what you want for recorded live input, which has already been sent to its
    audio nodes. Edits made by other means behind the horizon will need the
    proposed `dirtyBeat` path.
    **/
    horizon = -Infinity;

    /**
    .sort
    Whether to sort each frame's output by time. Nested sequences emit runs of
    events that are each sorted, but not sorted with respect to each other.
    **/
    sort = true;

    constructor(transport, sequence, target) {
        this.transport = transport;
        this.sequence  = sequence;
        this.target    = target;
    }

    #write(events, i) {
        let buffer = this.#buffer;
        const length = buffer.length;

        if (length > buffer.maxLength - SIZE) {
            const larger = new Events(2 * buffer.maxLength);
            larger.set(buffer);
            larger.length = length;
            buffer = this.#buffer = larger;
        }

        buffer[length]     = events[i];
        buffer[length + 1] = events[i + 1];
        buffer[length + 2] = events[i + 2];
        buffer[length + 3] = events[i + 3];
        buffer.length = length + SIZE;
    }

    #read(record, b1, b2, depth) {
        if (depth > MAXDEPTH) {
            throw new Error('StatelessSequence nesting deeper than ' + MAXDEPTH + ' – does a sequence contain itself?');
        }

        const events    = record.events;
        const instances = record.instances || nothing;
        const cache     = getCache(record);
        const w0        = this.#buffer.length;

        // Copy this record's own events in [b1, b2) to buffer
        let i = indexAtBeat(events, b1);
        let name;
        while (i < events.length && events[i] < b2) {
            name = toNameNumber(events[i + 1]);
            // Rate and sequence events are internal instructions
            if (name !== NAME.rate && name !== NAME.sequence) this.#write(events, i);
            i += SIZE;
        }

        // Read nested sequences active in [b1, b2), including those that
        // started before b1 and are still going
        const children = cache.children;
        let n = -1, c, s, d, instance, transform, child, p1, p2, c1, c2, wc, j, buffer;
        while ((c = children[++n]) !== undefined) {
            s = events[c];
            // Children are sorted by start beat, the rest start after b2
            if (s >= b2) break;
            d = events[c + 3];
            if (s + d <= b1) continue;

            instance = instances[events[c + 2]];
            if (!instance) throw new Error('StatelessSequence sequence event instance ' + events[c + 2] + ' not found in .instances');

            transform = instance.transform || nothing;
            child     = instance.sequence;

            // Parent beat window clipped to this child's span
            p1 = b1 > s ? b1 : s;
            p2 = b2 < s + d ? b2 : s + d;

            // Map window into child location, then child beats
            const childRates = getCache(child).rates;
            c1 = beatAtLocation(childRates, unapplyBeat(transform, p1 - s));
            c2 = beatAtLocation(childRates, unapplyBeat(transform, p2 - s));

            // Child appends its events, in child location, to buffer
            wc = this.#buffer.length;
            this.#read(child, c1, c2, depth + 1);

            // Bring them into this record's beat space
            buffer = this.#buffer;
            j = wc;
            while (j < buffer.length) {
                applyTransform(transform, buffer, j);
                buffer[j] += s;
                // TODO: addressing is TBD. Give routeless events the target
                if (instance.target && !toRoute(buffer[j + 1])) {
                    buffer[j + 1] += instance.target * ROUTE;
                }
                j += SIZE;
            }
        }

        // Convert everything appended at this level from beats to location
        const rates = cache.rates;
        buffer = this.#buffer;
        j = w0;
        while (j < buffer.length) {
            buffer[j] = locationAtBeat(rates, buffer[j]);
            j += SIZE;
        }
    }

    /**
    .process(frame)
    Reads events in `frame` – an object with transport locations `b1` and `b2`
    – converts them to context time and pushes them to `target`.
    **/
    process(frame) {
        const startLocation = this.startLocation;
        if (startLocation === undefined || frame.b2 <= startLocation) return;

        const l1 = frame.b1 < startLocation ? startLocation : frame.b1 ;
        const l2 = this.stopLocation < frame.b2 ? this.stopLocation : frame.b2 ;

        if (l1 < l2) {
            const rates = getCache(this.sequence).rates;
            const b1    = beatAtLocation(rates, l1 - startLocation);
            const b2    = beatAtLocation(rates, l2 - startLocation);

            this.#read(this.sequence, b1, b2, 0);

            const buffer    = this.#buffer;
            const transport = this.transport;

            // Locations are monotonic with time, so sort before converting
            if (this.sort) sortByBeat(buffer);

            let j = 0;
            while (j < buffer.length) {
                buffer[j] = transport.timeAtBeat(startLocation + buffer[j]);
                j += SIZE;
            }

            if (buffer.length) {
                this.target.push(buffer);
                buffer.length = 0;
            }

            this.horizon = l2;
        }

        if (this.stopLocation <= frame.b2) this.stop();
    }

    /**
    .start(location)
    Starts reading frames from `transport.frames` at transport `location`.
    **/
    start(location) {
        if (this.startLocation !== undefined) {
            throw new Error('Attempt to start a started StatelessSequence at location ' + location.toFixed(3));
        }

        this.startLocation = location;
        this.#consumer = this.transport.frames.each((frame) => this.process(frame));
        return this;
    }

    /**
    .stop(location)
    Stops at transport `location`, or immediately where `location` is not
    given.
    **/
    stop(location) {
        if (location !== undefined) {
            if (this.stopLocation < location) {
                throw new Error('Attempt to stop a stopped StatelessSequence at location ' + location.toFixed(3));
            }

            this.stopLocation = location;
            return this;
        }

        if (this.#consumer) {
            this.#consumer.stop();
            this.#consumer = undefined;
        }

        return this;
    }
}
