
import Stream from 'fn/stream/stream.js';
import { TYPES }  from 'sequence/modules/event/types.js';
import { CURVES } from 'sequence/modules/event/curves.js';
import { NOTE_ADDRESS, packAddress, unpackParam, unpackCurve } from 'sequence/modules/event/address.js';
import Transform  from 'sequence/modules/transform.js';
import { beatAtLocation, locationAtBeat } from 'sequence/modules/location.js';
import { resetRates, isIdentityRates, readRateEvents } from 'sequence/modules/rates.js';
import { interpolate } from './automation.js';
import { t60 } from './constants.js';
import Events from './events.js';
import Event  from './events/event.js';

/**
Sequencer(parent, identifier, events, sequence, target = 0, transform = Transform.identity)

Reads `sequence` on each scheduling frame `{ b1, b2 }` into a shared 24-byte
`events` heap. `parent` is any upstream timeline providing `.timeAtBeat()` and
`.beatAtTime()` — typically a `Transport` for the root sequencer, or an
enclosing `Sequencer` for a nested `SequenceEvent`.

Coordinate terminology used throughout this module:
- `location` : beat in `this.parent`'s coordinate space
- `beat`     : beat in `this.sequence`'s own local event space
- `time`     : AudioContext time in seconds

Each `Sequencer` works strictly in its own local beat space and transforms all
slots written during a slice (its own leaves, flushed `#stops`, lookahead ramps,
chased notes/controls, and any events written by nested children) in place on
`#events` into `this.parent`'s space before returning:

```
Transport (root parent)
  └─ Sequencer (root)  ──.push({ b1, b2 })──▶  Sequencer / Generator (child)
       │                                            │
       │  ◀── child writes slots in root beats ─────┘
       ├─ transformEvents() -> transport beats
       ├─ beatsToTimes()    -> AudioContext seconds (when downstream attached)
       ├─ #cued / #cuedControls (future stop pullback & seek-time control hold)
       └─ #emitRange()      -> sorted Stream.push(event)
```

Only sequencers with downstream consumers (`this[0]`) convert parent beats to
AudioContext seconds, track emitted future stops/controls, sort, and emit
pooled `Event` views — keeping nested children free to bubble beat-domain
events cleanly up arbitrary nesting depths.

Control-event handling:
- **Ramp lookahead:** `linear` and `exponential` ramps affect `AudioParam`s
  before their scheduled timestamp, so each slice looks ahead past `b2` (up to
  `stopBeat`) for the first control event of each automated param and schedules
  it early when it is a ramp, deduplicating subsequent frames via `#ramps`.
- **Chasing:** On the first frame after a mid-sequence `.start()` or `.seek()`,
  both spanning notes and automated control values (`set`, `linear`,
  `exponential`, `target`, `hold`) are chased at `b1`.
- **Seek holds:** On `.seek()` (or retrigger), any `(target, param)` with
  previously scheduled future automation past the cut receives a `param.hold`
  at the cut before post-cut controls are scheduled. `.stop()` leaves in-flight
  parameter automations undisturbed so release tails glide naturally.
**/

const BYTES     = Event.BYTES;
const BYTES16   = BYTES / 2;
const BYTES32   = BYTES / 4;
const BYTES64   = BYTES / 8;
const MAX_DEPTH = 32;

// Shared scratch param list used by #syncMeta, #chaseControls, and ramp lookahead.
// Safe to share at module scope ONLY because all three finish before child.push() runs.
const scratchParams = [];

// True when a packed control address is a lookahead ramp (linear or exponential)
function isRampAddress(addr) {
    if (addr < 16 || addr >= NOTE_ADDRESS) return false;
    const curve = unpackCurve(addr);
    return curve === CURVES.linear || curve === CURVES.exponential;
}

// Store or update a param's cached lookahead ramp in flat parallel arrays
function setRamp(ramps, param, ev, addr) {
    const r = ramps.params.indexOf(param);
    if (r >= 0) {
        ramps.events[r] = ev;
        ramps.beats[r]  = ev[0];
        ramps.values[r] = ev[3];
        ramps.addrs[r]  = addr;
    }
    else {
        ramps.params.push(param);
        ramps.events.push(ev);
        ramps.beats.push(ev[0]);
        ramps.values.push(ev[3]);
        ramps.addrs.push(addr);
    }
}

// True when `ev` matches the cached lookahead ramp at index `r` identically
function matchesRamp(ramps, r, ev, addr) {
    return ramps.events[r] === ev
        && ramps.beats[r] === ev[0]
        && ramps.values[r] === ev[3]
        && ramps.addrs[r] === addr;
}

// Find latest control event for `param` at index < `endIndex`, or -1
function findPrevControl(events, param, i) {
    while (i--) if (unpackParam(events[i][2]) === param) return i;
    return -1;
}

// Find earliest control event for `param` at index >= `startIndex` up to `stopBeat`, or -1
function findNextControl(controlEvents, startIndex, param, stopBeat) {
    for (let i = startIndex; i < controlEvents.length; i++) {
        const ev = controlEvents[i];
        if (ev[0] > stopBeat) break;
        if (unpackParam(ev[2]) === param) return i;
    }
    return -1;
}

// Evaluate `param`'s value at `beat`, given `events[index]` is its latest event <= `beat`
function evalControlValue(events, index, param, beat, rates, stopBeat) {
    const ev    = events[index];
    const b0    = ev[0];
    const curve = unpackCurve(ev[2]);
    const v0    = ev[3];

    // Hold freezes whatever value was in flight at b0
    if (curve === CURVES.hold) {
        const prev = findPrevControl(events, param, index);
        return prev >= 0 ? evalControlValue(events, prev, param, b0, rates, stopBeat) : undefined;
    }

    // Target approaches v0 exponentially with time constant ev[4]
    if (curve === CURVES.target) {
        const dur = ev[4] || 0;
        if (dur <= 0) return v0;

        const prev = findPrevControl(events, param, index);
        if (prev < 0) return undefined;

        const vStart = evalControlValue(events, prev, param, b0, rates, stopBeat);
        if (vStart === undefined || beat <= b0) return vStart;

        const t0  = toParentLocation(rates, b0);
        const t   = toParentLocation(rates, beat);
        const tau = toParentLocation(rates, b0 + dur) - t0;
        return interpolate[CURVES.target](vStart, v0, 0, t0, t, tau);
    }

    // Unsupported or stateless control curves have no concrete value to chase
    if (curve === CURVES.curve || curve === CURVES.cancel) return undefined;

    // Set, linear, or exponential: exact value at b0 is v0
    if (beat <= b0) return v0;

    // Interpolate in parent-location space when a following linear/exponential ramp spans beat
    const nextIdx = findNextControl(events, index + 1, param, stopBeat);
    if (nextIdx >= 0) {
        const next      = events[nextIdx];
        const nextCurve = unpackCurve(next[2]);
        if (nextCurve === CURVES.linear || nextCurve === CURVES.exponential) {
            const t0    = toParentLocation(rates, b0);
            const tNext = toParentLocation(rates, next[0]);
            const t     = toParentLocation(rates, beat);
            return interpolate[nextCurve](v0, next[3], t0, tNext, t);
        }
    }

    return v0;
}

// Scratch event for mapping/inverting a single location through a Transform
const locationScratch = {
    0: 0,
    type: '',
    transpose() {}
};

// Scratch event for transforming live slots in place on `#events`
const leafScratch = {
    0: 0,
    1: 0,
    2: 0,
    3: 0,
    4: 0,
    type: '',
    isDrumNote: false,
    get duration()  { return this[4]; },
    set duration(n) { this[4] = n; },
    transpose(n) {
        // Wrap chord roots into pitch-class range 0..11
        if (this[1] === TYPES.chord) {
            const r = (this[2] + Math.round(n)) % 12;
            this[2] = r < 0 ? r + 12 : r;
        }
        // Shift melodic pitches linearly
        else if (!this.isDrumNote) {
            this[2] += n;
        }
        return this;
    }
};


/*
getIndexAtBeat(events, beat)
Binary-searches sorted `events` for the lowest index `i` where
`events[i][0] >= beat`, or `events.length` if all events precede `beat`.
*/
function getIndexAtBeat(events, beat) {
    let lo = 0;
    let hi = events.length;

    // Narrow [lo, hi) until lo is the first event at or after beat
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (events[mid][0] < beat) lo = mid + 1;
        else hi = mid;
    }

    return lo;
}

// True when `transform` has no active transform instructions to apply
function isIdentityTransform(transform) {
    return transform === Transform.identity
        || !transform.instructions
        || transform.instructions[transform.index] === undefined;
}

// Convert parent-relative location -> current sequence's local beat
function toLocalBeat(rates, location) {
    return isIdentityRates(rates) ? location : beatAtLocation(rates, location);
}

// Convert current sequence's local beat -> parent-relative location
function toParentLocation(rates, beat) {
    return isIdentityRates(rates) ? beat : locationAtBeat(rates, beat);
}

// Virtual parent location corresponding to local beat 0 on `sequencer`
function originLocation(sequencer, rates, transform) {
    const startLoc = sequencer.startLocation || 0;
    if (!sequencer.startBeat) return startLoc;

    // Map startBeat through own rates and transform to find beat-0 anchor
    let rel = toParentLocation(rates, sequencer.startBeat);
    if (!isIdentityTransform(transform)) {
        locationScratch[0] = rel;
        transform.apply(locationScratch);
        rel = locationScratch[0];
    }

    return startLoc - rel;
}

// Convert parent `location` -> local beat on `sequencer` using synced `rates` & `transform`
function toBeat(sequencer, rates, transform, location) {
    let rel = location - originLocation(sequencer, rates, transform);

    // Invert SequenceEvent transform back to post-rates space
    if (!isIdentityTransform(transform)) {
        locationScratch[0] = rel;
        transform.unapply(locationScratch);
        rel = locationScratch[0];
    }

    return toLocalBeat(rates, rel);
}

// Walk up the `.parent` chain looking for sequence definition `#id`
function findSequence(sequencer, id) {
    let node = sequencer;

    while (node) {
        const list = node.sequence && node.sequence.sequences;
        if (list) {
            for (let i = 0; i < list.length; i++) {
                if (list[i].id === id) return list[i];
            }
        }
        node = node.parent;
    }

    return undefined;
}

/*
transformEvents(events, i0, i1, rates, transform, origin)
Transforms slots `[i0, i1)` in `events` in place from local beats into parent
locations, applying `rates`, `transform`, and `origin`.
*/

function transformEvents(events, i0, i1, rates, transform, origin) {
    if (i0 >= i1) return;

    const identityRates     = isIdentityRates(rates);
    const identityTransform = isIdentityTransform(transform);
    const f64 = events.f64;

    // Fast path: no rate changes or transforms - just shift beats by origin
    if (identityRates && identityTransform) {
        if (!origin) return;
        for (let idx = i0; idx < i1; idx++) {
            f64[BYTES64 * idx] += origin;
        }
        return;
    }

    const u16 = events.u16;
    const u32 = events.u32;
    const f32 = events.f32;

    for (let idx = i0; idx < i1; idx++) {
        const base64 = BYTES64 * idx;
        const base32 = BYTES32 * idx;
        const addr   = u16[BYTES16 * idx + 5];
        let b        = f64[base64];

        // 1. Start / Stop events: transform beat, pitch, and gain in place
        if (addr === TYPES.start || addr === TYPES.stop) {
            if (!identityRates) b = locationAtBeat(rates, b);

            if (!identityTransform) {
                leafScratch[0]   = b;
                leafScratch[1]   = addr;
                leafScratch[2]   = f32[base32 + 3];
                leafScratch[3]   = f32[base32 + 4];
                leafScratch[4]   = 0;
                leafScratch.type = 'note';
                transform.apply(leafScratch);
                b               = leafScratch[0];
                f32[base32 + 3] = leafScratch[2];
                f32[base32 + 4] = leafScratch[3];
            }

            f64[base64] = origin + b;
            continue;
        }

        // 2. Chord events: transform beat, root, hsid, and duration in place
        if (addr === TYPES.chord) {
            let dur = f32[base32 + 5];

            if (!identityRates) {
                const rel = locationAtBeat(rates, b);
                if (dur) dur = locationAtBeat(rates, b + dur) - rel;
                b = rel;
            }

            if (!identityTransform) {
                leafScratch[0]   = b;
                leafScratch[1]   = TYPES.chord;
                leafScratch[2]   = f32[base32 + 3];
                leafScratch[3]   = u32[base32 + 4];
                leafScratch[4]   = dur;
                leafScratch.type = 'chord';
                transform.apply(leafScratch);
                b               = leafScratch[0];
                f32[base32 + 3] = leafScratch[2];
                u32[base32 + 4] = leafScratch[3];
                dur             = leafScratch[4];
            }

            f64[base64]     = origin + b;
            f32[base32 + 5] = dur;
            continue;
        }

        // 3. Control events (addr >= 16): transform beat, value, and duration in place
        let dur = f32[base32 + 5];

        if (!identityRates) {
            const rel = locationAtBeat(rates, b);
            if (dur) dur = locationAtBeat(rates, b + dur) - rel;
            b = rel;
        }

        if (!identityTransform) {
            leafScratch[0]   = b;
            leafScratch[1]   = TYPES.control;
            leafScratch[2]   = addr;
            leafScratch[3]   = f32[base32 + 4];
            leafScratch[4]   = dur;
            leafScratch.type = 'control';
            transform.apply(leafScratch);
            b               = leafScratch[0];
            f32[base32 + 4] = leafScratch[3];
            dur             = leafScratch[4];
        }

        f64[base64]     = origin + b;
        f32[base32 + 5] = dur;
    }
}

/*
beatsToTimes(events, i0, i1, parent)
Converts slots `[i0, i1)` in `events` from `parent` locations (beats) into
AudioContext seconds via `parent.timeAtBeat()`, including `duration` on
`control` and `chord` events.
*/

function beatsToTimes(events, i0, i1, parent) {
    const f64 = events.f64;
    const f32 = events.f32;
    const u16 = events.u16;

    for (let idx = i0; idx < i1; idx++) {
        const base64 = BYTES64 * idx;
        const addr   = u16[BYTES16 * idx + 5];
        const l0     = f64[base64];
        const t0     = parent.timeAtBeat(l0);

        f64[base64] = t0;

        // Convert beat duration -> AudioContext seconds for control and chord events
        if (addr === TYPES.chord || addr >= 16) {
            const base32 = BYTES32 * idx;
            const dur    = f32[base32 + 5];
            if (dur) {
                f32[base32 + 5] = parent.timeAtBeat(l0 + dur) - t0;
            }
        }
    }
}



/*
sortIndices(indices, count, events)
Insertion-sorts `indices[0..count-1]` in ascending time order, breaking ties
by descending event priority (stop before start before control/chord), matching
sequence/modules/events/by-priority.js. Stable for equal priority.
*/

function priority(address) {
    return address === TYPES.stop ? 2 :
        address === TYPES.start ? 1 :
        0 ;
}

function sortIndices(indices, count, events) {
    const f64 = events.f64;
    const u16 = events.u16;

    for (let i = 1; i < count; i++) {
        const idx  = indices[i];
        const time = f64[BYTES64 * idx];
        const prio = priority(u16[BYTES16 * idx + 5]);
        let j = i - 1;

        // Shift earlier entries right while they belong after idx
        while (j >= 0) {
            const prevIdx  = indices[j];
            const prevTime = f64[BYTES64 * prevIdx];
            if (prevTime < time) break;
            if (prevTime === time && priority(u16[BYTES16 * prevIdx + 5]) >= prio) break;
            indices[j + 1] = prevIdx;
            j--;
        }

        indices[j + 1] = idx;
    }
}

/*
readEvent(identifier, events, stops, target, stopBeat, endBeat, event)
Writes a single local leaf `event` into `events` in local beats (splitting
`note` into `start` + `stop`, deferring cross-slice stops into `stops`).
*/
function readEvent(identifier, events, stops, target, stopBeat, endBeat, event) {
    const type = event[1];

    switch (type) {
        case TYPES.note: {
            const b0  = event[0];
            const dur = event[4] || 0;

            // Clamp note end beat to local stopBeat; skip zero/negative spans
            const b1 = Math.min(b0 + dur, stopBeat);
            if (b1 <= b0) break;

            const pitch = event[2];
            const gain  = event[3];

            // Mint voice id and write start event in local beats
            const id = identifier.createId(target);
            events.writeStart(b0, target, pitch, gain, 0, id);

            // Note ends within this slice: write stop immediately (id freed once stop time passes)
            if (b1 < endBeat) {
                events.writeStop(b1, target, pitch, gain, 0, id);
                break;
            }

            // Note outlives this slice: store stop in local beats with same id
            stops.writeStop(b1, target, pitch, gain, 0, id);
            break;
        }

        /*case TYPES.start: {
            events.writeStart(event[0], target, event[2], event[3], 0, 0);
            break;
        }

        case TYPES.stop: {
            events.writeStop(event[0], target, event[2], event[3], 0, 0);
            break;
        }*/

        case TYPES.control: {
            events.writeControl(event[0], target, event[2], event[3], event[4] || 0);
            break;
        }

        case TYPES.chord: {
            events.writeChord(event[0], target, event[2], event[3], event[4] || 0);
            break;
        }
    }
}

/*
flushStops(stops, events, cutoff, all)
Copies pending local-beat stops before `cutoff` (or all pending stops, clamped
to `cutoff`, when `all` is true) into `events`, and compacts surviving stops
downward in place.
*/
function flushStops(stops, events, cutoff, all) {
    const size = stops.size;
    if (!size) return;

    const f64 = stops.f64;
    let write = 0;

    // Copy due/clamped stops into events; compact surviving stops in place
    for (let i = 0; i < size; i++) {
        const beat = f64[BYTES64 * i];
        if (all || beat < cutoff) {
            const dst = events.copyFrom(stops, i);
            // Clamp end beat to cutoff when flushing all remaining stops
            if (all && beat > cutoff) events.f64[BYTES64 * dst] = cutoff;
        }
        else {
            if (write !== i) stops.copy(i, write);
            write++;
        }
    }

    stops.size = write;
}

/*
trackStops(cued, events, i0, i1, identifier, nowTime)
Scans converted-to-seconds slots `[i0, i1)` in `events`. Any `stop` still in
the future (`stopTime > nowTime`) is copied into `cued` with its voice id kept
occupied; past/immediate stops free their voice ids immediately.
*/
function trackStops(cued, events, i0, i1, identifier, nowTime) {
    const f64 = events.f64;
    const u16 = events.u16;
    const u8  = events.u8;

    for (let idx = i0; idx < i1; idx++) {
        // Ignore non-stop events
        if (u16[BYTES16 * idx + 5] !== TYPES.stop) continue;

        // Future stop: retain in cued buffer until its timestamp passes
        if (cued && f64[BYTES64 * idx] > nowTime) {
            cued.copyFrom(events, idx);
        }
        // Past or immediate stop: release voice id now
        else {
            const id = u8[BYTES * idx + 23];
            if (id) identifier.deleteId(u16[BYTES16 * idx + 4], id);
        }
    }
}

/*
pruneCued(cued, identifier, nowTime)
Drops cued stops whose scheduled time has passed (`stopTime <= nowTime`),
releasing their voice ids and compacting surviving entries in place.
*/
function pruneCued(cued, identifier, nowTime) {
    const size = cued.size;
    if (!size) return;

    const f64 = cued.f64;
    const u16 = cued.u16;
    const u8  = cued.u8;
    let write = 0;

    // Release ids for elapsed stops and compact surviving cued entries
    for (let i = 0; i < size; i++) {
        if (f64[BYTES64 * i] <= nowTime) {
            const id = u8[BYTES * i + 23];
            if (id) identifier.deleteId(u16[BYTES16 * i + 4], id);
        }
        else {
            if (write !== i) cued.copy(i, write);
            write++;
        }
    }

    cued.size = write;
}

/*
flushCued(cued, events, identifier, cutTime, nowTime)
Re-emits any cued stop scheduled after `cutTime` at `cutTime` (already in
AudioContext seconds). Frees ids for stops at or before `nowTime`, and retains
still-future entries in `cued` with updated timestamps.
*/
function flushCued(cued, events, identifier, cutTime, nowTime) {
    const size = cued.size;
    if (!size) return;

    const f64 = cued.f64;
    const u16 = cued.u16;
    const u8  = cued.u8;
    let write = 0;

    for (let i = 0; i < size; i++) {
        const stopTime = f64[BYTES64 * i];

        // Previously emitted stop lies past cutTime: pull it earlier to cutTime
        if (stopTime > cutTime) {
            const dst = events.copyFrom(cued, i);
            events.f64[BYTES64 * dst] = cutTime;

            // Keep in cued at cutTime if cut itself is still in the future
            if (cutTime > nowTime) {
                f64[BYTES64 * i] = cutTime;
                if (write !== i) cued.copy(i, write);
                write++;
            }
            // Immediate cut: voice id can be released now
            else {
                const id = u8[BYTES * i + 23];
                if (id) identifier.deleteId(u16[BYTES16 * i + 4], id);
            }
        }
        // Already elapsed stop: release id and drop
        else if (stopTime <= nowTime) {
            const id = u8[BYTES * i + 23];
            if (id) identifier.deleteId(u16[BYTES16 * i + 4], id);
        }
        // Still-future stop already earlier than cutTime: leave untouched in cued
        else {
            if (write !== i) cued.copy(i, write);
            write++;
        }
    }

    cued.size = write;
}

/*
trackControls(keys, times, events, i0, i1, nowTime)
Scans converted-to-seconds slots `[i0, i1)` in `events` and records the latest
effective end time (in seconds) for each `(target, param)` whose scheduled
automation extends past `nowTime`.
*/
function trackControls(keys, times, events, i0, i1, nowTime) {
    const f64 = events.f64;
    const f32 = events.f32;
    const u16 = events.u16;

    for (let idx = i0; idx < i1; idx++) {
        const addr = u16[BYTES16 * idx + 5];
        if (addr < 16 || addr >= NOTE_ADDRESS) continue;

        const curve = unpackCurve(addr);
        if (curve === CURVES.hold || curve === CURVES.cancel) continue;

        // Compute effective automation end time (including target/curve tail)
        const t0      = f64[BYTES64 * idx];
        const dur     = f32[BYTES32 * idx + 5];
        const endTime = curve === CURVES.target ? t0 + dur * t60 :
            curve === CURVES.curve ? t0 + dur :
            t0 ;
        if (endTime <= nowTime) continue;

        // Pack (target, param) into a single 28-bit unsigned key and keep max endTime
        const key = ((u16[BYTES16 * idx + 4] << 12) | unpackParam(addr)) >>> 0;
        const pos = keys.indexOf(key);
        if (pos >= 0) {
            if (endTime > times[pos]) times[pos] = endTime;
        }
        else {
            keys.push(key);
            times.push(endTime);
        }
    }
}

/*
pruneCuedControls(keys, times, nowTime)
Drops tracked `(target, param)` entries whose latest scheduled automation has
elapsed (`endTime <= nowTime`), compacting both parallel arrays in place.
*/
function pruneCuedControls(keys, times, nowTime) {
    let write = 0;

    for (let i = 0; i < keys.length; i++) {
        if (times[i] > nowTime) {
            if (write !== i) {
                keys[write]  = keys[i];
                times[write] = times[i];
            }
            write++;
        }
    }

    keys.length  = write;
    times.length = write;
}

/*
flushCuedControls(keys, times, events, cutTime, nowTime)
Emits `param.hold` at `cutTime` (already in AudioContext seconds) for every
tracked `(target, param)` whose scheduled automation extends past `cutTime`,
retaining entries at `cutTime` only when `cutTime > nowTime`.
*/
function flushCuedControls(keys, times, events, cutTime, nowTime) {
    let write = 0;

    for (let i = 0; i < keys.length; i++) {
        const key     = keys[i];
        const endTime = times[i];

        // Previously scheduled automation extends past cutTime: arrest it with hold
        if (endTime > cutTime) {
            const target = key >>> 12;
            const param  = key & 0x0FFF;
            events.writeControl(cutTime, target, packAddress(param, CURVES.hold), 0, 0);

            // Keep entry at cutTime if cut itself is still in the future
            if (cutTime > nowTime) {
                keys[write]  = key;
                times[write] = cutTime;
                write++;
            }
        }
        // Still-future automation finishing at or before cutTime: keep untouched
        else if (endTime > nowTime) {
            if (write !== i) {
                keys[write]  = key;
                times[write] = endTime;
            }
            write++;
        }
    }

    keys.length  = write;
    times.length = write;
}


export default class Sequencer extends Stream {
    // Shared id generator for pairing start and stop events
    #identifier;
    // Shared 24-byte events buffer written into on each scheduling frame
    #events;
    // Event transform applied when bubbling local events to parent space
    #transform;
    // Cached rate automation table (rebuilt when sequence.events.version changes)
    #rates             = [0, CURVES.set, 1, 0];
    // Cached SequenceEvent list rebuilt when sequence.events.version changes
    #sequenceEvents    = [];
    // Cached ControlEvent list rebuilt when sequence.events.version changes
    #controlEvents     = [];
    // Count of distinct automated params in #controlEvents for early lookahead exit
    #controlParamCount = 0;
    // Flat lookahead ramp dedup cache { params, events, beats, values, addrs } (lazy)
    #ramps             = null;
    // Last seen sequence.events.version for cache invalidation
    #version           = undefined;
    // Active child Sequencers keyed by triggering SequenceEvent
    #children          = new Map();
    // Reusable frame object passed to child.push() (count stamps active children)
    #frame             = { count: 0, b1: 0, b2: 0, chase: false };
    // Deferred note-offs held in local beats (lazily allocated on first read slice)
    #stops             = null;
    // Emitted future note-offs held in AudioContext seconds for cut/stop pullback (lazy)
    #cued              = null;
    // Packed (target << 12) | param keys for emitted future controls on root (lazy)
    #cuedKeys          = null;
    // Latest scheduled end times (seconds) parallel to #cuedKeys (lazy)
    #cuedTimes         = null;
    // Scratch index array for sorting emitted slots (lazily allocated when downstream exists)
    #order             = null;
    // End location of the last processed frame, used for immediate stop() flushes
    #lastLocation      = 0;
    // End beat (b2) of the last pushed frame for this active run (lookahead frontier)
    #frontier          = undefined;
    // Queued parent location at which a pending seek() cut will take effect
    #seekLocation      = undefined;
    // Target local beat to jump to when #seekLocation is reached
    #seekBeat          = 0;
    // True on the first frame after a mid-sequence start/seek to chase spanning notes/controls
    #chasing           = false;

    constructor(parent, identifier, events, sequence, target = 0, transform = Transform.identity) {
        super();

        // Guard required dependencies explicitly
        if (!parent || typeof parent.timeAtBeat !== 'function') {
            throw new Error('Sequencer() requires a parent with .timeAtBeat()');
        }
        if (!identifier || typeof identifier.createId !== 'function') {
            throw new Error('Sequencer() requires a note identifier with .createId()');
        }
        if (!events || !events.f64) {
            throw new Error('Sequencer() requires an Events buffer');
        }

        // Bind dependencies and initialise idle playback state
        this.parent        = parent;
        this.#identifier   = identifier;
        this.#events       = events;
        this.sequence      = sequence;
        this.target        = target;
        this.#transform    = transform;
        this.startLocation = undefined;
        this.stopLocation  = undefined;
        this.startBeat     = 0;
    }

    /**
    .beatAtLocation(location)
    Converts a parent `location` to a local beat within `.sequence`, accounting
    for `.startLocation`, `.startBeat`, `#transform`, and rate events.
    **/

    beatAtLocation(location) {
        // Update rates if sequence events have changed
        this.#syncMeta();
        return toBeat(this, this.#rates, this.#transform, location);
    }

    /**
    .locationAtBeat(beat)
    Converts a local `beat` within `.sequence` to a location in `.parent`,
    accounting for rate events, `#transform`, `.startBeat`, and `.startLocation`.
    **/

    locationAtBeat(beat) {
        // Update rates if sequence events have changed
        this.#syncMeta();
        const rates     = this.#rates;
        const transform = this.#transform;
        let rel = toParentLocation(rates, beat);

        // Apply SequenceEvent transform in parent-relative location space
        if (!isIdentityTransform(transform)) {
            locationScratch[0] = rel;
            transform.apply(locationScratch);
            rel = locationScratch[0];
        }

        return originLocation(this, rates, transform) + rel;
    }

    /**
    .timeAtBeat(beat)
    Converts a local `beat` within `.sequence` to AudioContext time in seconds
    by bubbling `.locationAtBeat(beat)` up through `.parent.timeAtBeat()`.
    **/

    timeAtBeat(beat) {
        return this.parent.timeAtBeat(this.locationAtBeat(beat));
    }

    /**
    .beatAtTime(time)
    Converts an AudioContext `time` in seconds to a local beat within
    `.sequence` via `.parent.beatAtTime()` and `.beatAtLocation()`.
    **/

    beatAtTime(time) {
        return this.beatAtLocation(this.parent.beatAtTime(time));
    }

    /**
    .start(location = 0, beat = 0)
    Starts playback at parent `location`, beginning from local `beat`. If
    already running, retriggers by cancelling any pending `.stop(location)` and
    scheduling a `.seek(location, beat)`. Warns on duplicate identical calls.
    **/

    start(location = 0, beat = 0) {
        // Already running: either warn on duplicate call or retrigger via seek()
        if (this.startLocation !== undefined) {
            const sameActive = this.#seekLocation === undefined
                && location === this.startLocation
                && beat === this.startBeat;
            const sameQueued = this.#seekLocation !== undefined
                && location === this.#seekLocation
                && beat === this.#seekBeat;

            if (sameActive || sameQueued) {
                console.warn('Sequencer.start() called twice with the same location (' + location + ') and beat (' + beat + ')');
                return this;
            }

            // Cancel any pending stop and schedule sample-accurate retrigger
            this.stopLocation = undefined;
            return this.seek(location, beat);
        }

        // Cold start from idle: anchor location/beat and chase notes if beat > 0
        this.startLocation = location;
        this.stopLocation  = undefined;
        this.startBeat     = beat;
        this.#seekLocation = undefined;
        this.#chasing      = beat > 0;
        this.#lastLocation = location;

        // If location is already inside the scheduled frontier, backfill immediately
        const frontier = this.#getFrontier();
        if (frontier !== undefined && location < frontier && !(this.parent instanceof Sequencer)) {
            this.#backfill(location, frontier, beat > 0);
        }

        return this;
    }

    /**
    .seek(location, beat = 0)
    Schedules a sample-accurate jump to local `beat` at parent `location`. When
    `location` falls inside the already-scheduled frontier, flushes active and
    cued note stops, emits `param.hold` for any `(target, param)` with future
    scheduled automation past the cut, chases spanning notes and control values
    at `beat`, and backfills `[location, frontier)` immediately; otherwise
    queues the cut for the future frame containing `location`.

    When called while idle, updates `.startBeat` without starting playback.
    **/

    seek(location, beat = 0) {
        // Idle: cue startBeat for the next start() call
        if (this.startLocation === undefined) {
            this.startBeat = beat;
            return this;
        }

        // Immediate cut + backfill when location is inside the scheduled frontier
        const frontier = this.#getFrontier();
        if (frontier !== undefined && location < frontier && !(this.parent instanceof Sequencer)) {
            const startIndex = this.#events.size;
            const nowTime    = this[0] ? this.#getNowTime(location, false) : Infinity;
            const cutTime    = this[0] ? this.parent.timeAtBeat(location) : undefined;

            // Flush active notes & children at cut, convert to seconds, and pull/hold cued events
            this.#flushCut(location, false);
            this.#commitBeats(startIndex, this.#events.size, nowTime);
            this.#flushPendingCued(cutTime, nowTime, true);

            // Re-anchor and backfill remaining lookahead window [location, frontier)
            this.startLocation = location;
            this.startBeat     = beat;
            this.#seekLocation = undefined;
            this.#chasing      = false;

            const postIndex = this.#events.size;
            this.#readSlice(location, frontier, beat > 0);
            this.#lastLocation = frontier;
            this.#frontier     = frontier;

            // Convert post-cut slice to seconds, track new future events, and emit combined batch
            this.#commitBeats(postIndex, this.#events.size, nowTime);
            if (this[0]) this.#emitRange(startIndex, this.#events.size);
            return this;
        }

        // Running (future cut): queue cut at parent location
        this.#seekLocation = location;
        this.#seekBeat     = beat;
        return this;
    }

    /**
    .stop(location)
    Stops playback. When `location` is given and lies in the future, defers
    stopping until a frame reaches `location`, flushes pending note stops at
    `location`, and returns to idle (staying piped for reuse). When `location`
    is at or behind the scheduled frontier, flushes active and cued stops and
    emits immediately. When `location` is omitted, flushes immediately and
    permanently stops the stream (`super.stop()`).
    **/

    stop(location) {
        // No location: flush active stops, cued stops & children immediately and close stream
        if (location === undefined) {
            const startIndex = this.#events.size;
            const cutTime    = this[0] ? this.parent.timeAtBeat(this.#lastLocation) : undefined;
            this.#flushCut(this.#lastLocation, true);
            this.#commitBeats(startIndex, this.#events.size, Infinity);
            this.#flushPendingCued(cutTime, Infinity, false);

            // Transition to idle before emitting so a throwing consumer cannot wedge playback
            this.startLocation = undefined;
            this.stopLocation  = undefined;
            this.#seekLocation = undefined;
            this.#frontier     = undefined;

            if (this[0]) this.#emitRange(startIndex, this.#events.size);
            return super.stop();
        }

        // Idle: ignore scheduled stop so no stray stopLocation is left behind
        if (this.startLocation === undefined) return this;

        // Guard against moving an already-scheduled stop later
        if (this.stopLocation !== undefined && this.stopLocation < location) {
            throw new Error('Sequencer.stop() already stopping at location ' + this.stopLocation.toFixed(3));
        }

        // Immediate cut when location is at or behind the already-scheduled frontier
        const frontier = this.#getFrontier();
        if (frontier !== undefined && location <= frontier && !(this.parent instanceof Sequencer)) {
            const startIndex = this.#events.size;
            const nowTime    = this[0] ? this.#getNowTime(location, false) : Infinity;
            const cutTime    = this[0] ? this.parent.timeAtBeat(location) : undefined;
            this.#flushCut(location, false);
            this.#commitBeats(startIndex, this.#events.size, nowTime);
            this.#flushPendingCued(cutTime, nowTime, false);

            // Transition to idle before emitting so a throwing consumer cannot wedge playback
            this.startLocation = undefined;
            this.stopLocation  = undefined;
            this.#seekLocation = undefined;
            this.#frontier     = undefined;

            if (this[0]) this.#emitRange(startIndex, this.#events.size);
            return this;
        }

        this.stopLocation = location;
        return this;
    }

    /**
    .push(frame)
    Processes a scheduling frame `{ b1, b2 }` (in `.parent` location space),
    writing live events into `#events` transformed into `.parent` locations.
    Drives nested sequences via `child.push(frame)`. If downstream consumers
    are attached (`this[0]`), converts parent locations to AudioContext seconds,
    sorts by `(time, priority)`, and pushes pooled `Event` views downstream.
    **/

    push(frame) {
        const { b1, b2 } = frame;
        const startLoc   = this.startLocation;

        // Ignore frame if idle, pruning any elapsed cued stops/controls from an earlier run
        if (startLoc === undefined) {
            if (this[0] && ((this.#cued && this.#cued.size) || (this.#cuedKeys && this.#cuedKeys.length))) {
                this.#flushPendingCued(undefined, this.#getNowTime(b1, true), false);
            }
            return;
        }

        // Compute stop boundary; allow frames reaching stopLocation even when
        // stopLocation precedes startLocation (e.g. Stop clicked in lookahead)
        const stopLoc  = this.stopLocation !== undefined ? this.stopLocation : Infinity;
        const stopping = stopLoc <= b2;
        if (!stopping && (b2 <= b1 || b2 <= startLoc)) {
            if (this[0] && ((this.#cued && this.#cued.size) || (this.#cuedKeys && this.#cuedKeys.length))) {
                this.#flushPendingCued(undefined, this.#getNowTime(b1, true), false);
            }
            return;
        }

        // Clamp frame window [b1, b2) to active span [startLocation, stopLocation)
        const l1    = b1 < startLoc ? startLoc : b1;
        const l2    = stopLoc < b2 ? stopLoc : b2;
        const chase = this.#chasing || !!frame.chase;

        this.#lastLocation = l2;
        this.#frontier     = b2;
        const startIndex   = this.#events.size;
        let commitStart    = startIndex;
        let didSeek        = false;

        if (l1 < l2) {
            const seekLoc = this.#seekLocation;

            // A queued seek falls inside this frame: split frame at cut
            if (seekLoc !== undefined && seekLoc < l2) {
                const cut = seekLoc < l1 ? l1 : seekLoc;
                didSeek = true;

                // 1a. Play pre-cut slice at the previous position (clamped to cut)
                if (l1 < cut) {
                    this.#readSlice(l1, cut, chase, cut);
                }

                // 1b. Flush pre-cut stops & children, commit pre-cut slice, and hold future controls
                this.#flushCut(cut, false);
                const nowTime = this[0] ? this.#getNowTime(b1, true) : Infinity;
                const cutTime = this[0] ? this.parent.timeAtBeat(cut) : undefined;
                this.#commitBeats(startIndex, this.#events.size, nowTime);
                this.#flushPendingCued(cutTime, nowTime, true);

                // Re-anchor for post-cut slice
                this.startLocation = cut;
                this.startBeat     = this.#seekBeat;
                this.#seekLocation = undefined;
                this.#chasing      = this.startBeat > 0;
                commitStart        = this.#events.size;

                // 1c. Play post-cut slice from the new position within the same frame
                if (cut < l2) {
                    this.#readSlice(cut, l2, this.#chasing);
                }
            }
            // Normal unsplit frame: read local slice and bubble up to parent space
            else {
                this.#readSlice(l1, l2, chase);
            }

            // Chasing applies only to the first active frame after start/seek
            this.#chasing = false;
        }

        // If frame reaches stopLocation, flush all remaining stops and children
        if (stopping) {
            this.#flushCut(stopLoc, false);
        }

        // Convert remaining beat slots to seconds, maintain cued events, and emit
        const nowTime = this[0] ? this.#getNowTime(b1, true) : Infinity;
        // Prune elapsed cued stops/controls before appending new ones so #cued cannot deadlock
        if (!didSeek && !stopping) {
            this.#flushPendingCued(undefined, nowTime, false);
        }
        this.#commitBeats(commitStart, this.#events.size, nowTime);
        if (stopping) {
            const cutTime = this[0] ? this.parent.timeAtBeat(stopLoc) : undefined;
            this.#flushPendingCued(cutTime, nowTime, false);
        }
        // Return to idle before emitting once stopLocation is reached (staying piped for reuse)
        if (stopping) {
            this.startLocation = undefined;
            this.stopLocation  = undefined;
            this.#seekLocation = undefined;
            this.#frontier     = undefined;
        }
        if (this[0]) this.#emitRange(startIndex, this.#events.size);
    }

    // Current lookahead scheduling frontier in parent location space, or undefined
    #getFrontier() {
        const parent = this.parent;
        // Live Transport: Frames.currentTime starts at 0 and lags at frame.t1 while
        // Stream.push() is still notifying post-sequencer frame listeners; never
        // under-report below #frontier already processed by this sequencer.
        if (parent.frames && parent.status !== 'idle' && parent.frames.currentTime) {
            const frameFrontier = parent.beatAtTime(parent.frames.currentTime);
            return this.#frontier !== undefined && this.#frontier > frameFrontier ?
                this.#frontier :
                frameFrontier ;
        }
        return this.#frontier;
    }

    // Safe past timestamp in AudioContext seconds for pruning elapsed cued stops/controls
    #getNowTime(fallbackLocation, isPush) {
        const parent = this.parent;
        // Live Transport: never prune ahead of speaker outputTime or context.currentTime
        if (parent.timeAtDomTime) {
            const domNow = parent.timeAtDomTime(performance.now());
            const ctxNow = parent.context ? parent.context.currentTime : domNow;
            return domNow < ctxNow ? domNow : ctxNow;
        }
        // Live mock Transport with frames: use context.currentTime
        if (parent.context && (!isPush || parent.frames)) {
            return parent.context.currentTime;
        }
        // Beat-stepped mock transport: convert fallback location to seconds
        return parent.timeAtBeat(fallbackLocation);
    }

    // Record future stops in #cued (lazy, capped at 1/4 of main Events cap) and release past ids
    #trackStops(i0, i1, nowTime) {
        if (i0 >= i1) return;
        if (!this.#cued) {
            const cap = Math.max(16, (this.#events.buffer.maxByteLength / BYTES) >>> 2);
            this.#cued = new Events(16, cap);
        }
        trackStops(this.#cued, this.#events, i0, i1, this.#identifier, nowTime);
    }

    // Record latest future control end time per (target, param) (lazy)
    #trackControls(i0, i1, nowTime) {
        if (i0 >= i1) return;
        if (!this.#cuedKeys) {
            this.#cuedKeys  = [];
            this.#cuedTimes = [];
        }
        trackControls(this.#cuedKeys, this.#cuedTimes, this.#events, i0, i1, nowTime);
    }

    // Convert beat-domain slots [i0, i1) to seconds and track future stops & controls
    #commitBeats(i0, i1, nowTime) {
        if (i0 >= i1) return;

        if (this[0]) {
            beatsToTimes(this.#events, i0, i1, this.parent);
            this.#trackStops(i0, i1, nowTime);
            this.#trackControls(i0, i1, nowTime);
        }
        else if (!(this.parent instanceof Sequencer)) {
            // Unpiped root sequencer: release voice ids immediately to avoid leaks
            trackStops(null, this.#events, i0, i1, this.#identifier, Infinity);
        }
    }

    // Prune or cut cued future stops and (on seek/restart) future control automations
    #flushPendingCued(cutTime, nowTime, holdControls) {
        if (!this[0]) {
            if (!(this.parent instanceof Sequencer)) {
                if (this.#cued && this.#cued.size) pruneCued(this.#cued, this.#identifier, Infinity);
                if (this.#cuedKeys) {
                    this.#cuedKeys.length  = 0;
                    this.#cuedTimes.length = 0;
                }
            }
            return;
        }

        // Pull cued note stops to cutTime or prune elapsed ones
        if (this.#cued && this.#cued.size) {
            if (cutTime !== undefined) flushCued(this.#cued, this.#events, this.#identifier, cutTime, nowTime);
            else pruneCued(this.#cued, this.#identifier, nowTime);
        }

        // Hold future control automations at cutTime (on seek/restart) or prune elapsed ones
        if (this.#cuedKeys && this.#cuedKeys.length) {
            if (holdControls && cutTime !== undefined) {
                flushCuedControls(this.#cuedKeys, this.#cuedTimes, this.#events, cutTime, nowTime);
            }
            else {
                pruneCuedControls(this.#cuedKeys, this.#cuedTimes, nowTime);
            }
        }
    }

    // Immediately read and emit [location, frontier) when starting inside lookahead
    #backfill(location, frontier, chase) {
        const startIndex = this.#events.size;
        const nowTime    = this[0] ? this.#getNowTime(location, false) : Infinity;
        const cutTime    = this[0] ? this.parent.timeAtBeat(location) : undefined;

        // Prune elapsed stops and hold any lingering future controls from a prior stopped run
        if (this[0]) {
            if (this.#cued && this.#cued.size) pruneCued(this.#cued, this.#identifier, nowTime);
            if (this.#cuedKeys && this.#cuedKeys.length) {
                flushCuedControls(this.#cuedKeys, this.#cuedTimes, this.#events, cutTime, nowTime);
            }
        }

        const postIndex = this.#events.size;
        this.#readSlice(location, frontier, chase);
        this.#chasing      = false;
        this.#lastLocation = frontier;
        this.#frontier     = frontier;

        // Convert newly written slice to seconds, track future events, and emit combined batch
        this.#commitBeats(postIndex, this.#events.size, nowTime);
        if (this[0]) this.#emitRange(startIndex, this.#events.size);
    }

    #syncMeta() {
        const events = this.sequence.events;

        // Cache hit when sequence.events.version has not changed
        if (events.version !== undefined && this.#version === events.version) {
            return;
        }

        // Rebuild rate automation table in place
        resetRates(this.#rates);
        readRateEvents(this.#rates, events);

        // Collect SequenceEvents and ControlEvents in place for fast lookup
        const seqEvents     = this.#sequenceEvents;
        const controlEvents = this.#controlEvents;
        seqEvents.length     = 0;
        controlEvents.length = 0;

        let n = -1;
        while (++n < events.length) {
            const ev   = events[n];
            const type = ev[1];
            if (type === TYPES.sequence) {
                seqEvents.push(ev);
            }
            else if (type === TYPES.control && ev[2] >= 16 && ev[2] < NOTE_ADDRESS) {
                controlEvents.push(ev);
            }
        }

        // Count distinct automated params so ramp lookahead can exit early
        if (controlEvents.length) {
            scratchParams.length = 0;
            for (let i = 0; i < controlEvents.length; i++) {
                const param = unpackParam(controlEvents[i][2]);
                if (!scratchParams.includes(param)) scratchParams.push(param);
            }
            this.#controlParamCount = scratchParams.length;
        }
        else {
            this.#controlParamCount = 0;
        }

        this.#version = events.version;
    }

    // Flush all local `#stops` & children at parent `location`, transformed into parent space
    #flushCut(location, permanent) {
        // Clear lookahead ramp dedup cache so future runs/loops re-schedule ramps cleanly
        if (this.#ramps) {
            this.#ramps.params.length = 0;
            this.#ramps.events.length = 0;
            this.#ramps.beats.length  = 0;
            this.#ramps.values.length = 0;
            this.#ramps.addrs.length  = 0;
        }
        if ((!this.#stops || !this.#stops.size) && !this.#children.size) return;

        this.#syncMeta();
        const rates     = this.#rates;
        const transform = this.#transform;
        const localCut  = toBeat(this, rates, transform, location);
        const s0        = this.#events.size;

        // Flush own stops and active children in local beats
        if (this.#stops) flushStops(this.#stops, this.#events, localCut, true);
        if (permanent) this.#stopChildren();
        else this.#stopChildrenAt(localCut);

        // Transform newly written local-beat stops into parent location space
        const origin = originLocation(this, rates, transform);
        transformEvents(this.#events, s0, this.#events.size, rates, transform, origin);
    }

    // Chase automated control values spanning `b1` on first frame after a mid-sequence start/seek
    #chaseControls(b1, stopBeat, rates) {
        const controlEvents = this.#controlEvents;
        const idx = getIndexAtBeat(controlEvents, b1);
        if (idx === 0) return;

        const paramCount = this.#controlParamCount;
        scratchParams.length = 0;

        // Walk backwards before b1 to find each automated param's most recent control event
        for (let k = idx - 1; k >= 0; k--) {
            const prev  = controlEvents[k];
            const addr  = prev[2];
            const param = unpackParam(addr);

            if (scratchParams.includes(param)) continue;
            scratchParams.push(param);

            // Inspect any event for this param at or after b1
            const nextIdx   = findNextControl(controlEvents, idx, param, stopBeat);
            const next      = nextIdx >= 0 ? controlEvents[nextIdx] : null;
            const nextAtB1  = next && next[0] === b1;
            const nextCurve = next ? unpackCurve(next[2]) : -1;

            // Skip chasing if an explicit set or cancel already anchors this param right at b1
            if (nextAtB1 && (nextCurve === CURVES.set || nextCurve === CURVES.cancel)) {
                if (scratchParams.length === paramCount) break;
                continue;
            }

            // Compute and anchor the exact interpolated/held value at b1
            const val = evalControlValue(controlEvents, k, param, b1, rates, stopBeat);
            if (val !== undefined) {
                this.#events.writeControl(b1, this.target, packAddress(param, CURVES.set), val, 0);
            }

            // Landing right on a ramp at b1: mark handled so normal loop skips the redundant ramp
            if (nextAtB1 && (nextCurve === CURVES.linear || nextCurve === CURVES.exponential)) {
                if (!this.#ramps) this.#ramps = { params: [], events: [], beats: [], values: [], addrs: [] };
                setRamp(this.#ramps, param, next, next[2]);
            }
            // Continuing an in-flight target decay past b1: re-issue target from chased value
            else if (
                unpackCurve(addr) === CURVES.target
                && (prev[4] || 0) > 0
                && !(next && (nextCurve === CURVES.linear || nextCurve === CURVES.exponential))
                && !(nextAtB1 && (nextCurve === CURVES.target || nextCurve === CURVES.hold))
            ) {
                this.#events.writeControl(b1, this.target, addr, prev[3], prev[4]);
            }

            // Exit early once every automated param in this sequence has been chased
            if (scratchParams.length === paramCount) break;
        }
    }

    #readSlice(l1, l2, chase, stopLocation = this.stopLocation) {
        // Sync cached #rates, #sequenceEvents, and #controlEvents once for this slice
        this.#syncMeta();

        const rates     = this.#rates;
        const transform = this.#transform;
        const s0        = this.#events.size;

        // Convert clamped parent locations [l1, l2) into local beat window [b1, b2)
        let b1 = toBeat(this, rates, transform, l1);
        let b2 = toBeat(this, rates, transform, l2);
        if (b1 > b2) {
            const tmp = b1;
            b1 = b2;
            b2 = tmp;
        }

        // Compute local stopBeat for clamping notes and ramp lookahead
        const stopBeat = stopLocation !== undefined ?
            toBeat(this, rates, transform, stopLocation) :
            Infinity ;

        // Flush any deferred local stops falling before b2
        if (this.#stops) flushStops(this.#stops, this.#events, b2, false);

        const events = this.sequence.events;

        // Lazily allocate local #stops buffer (capped at 1/4 of main Events cap)
        if (!this.#stops) {
            const cap = Math.max(16, (this.#events.buffer.maxByteLength / BYTES) >>> 2);
            this.#stops = new Events(16, cap);
        }

        // 1. Binary-search for first local event at or after b1
        let i = getIndexAtBeat(events, b1);

        // On first frame after mid-sequence start/seek, chase notes and control values spanning b1
        if (chase) {
            for (let k = 0; k < i; k++) {
                const ev = events[k];
                if (ev[1] === TYPES.note && ev[0] + (ev[4] || 0) > b1) {
                    readEvent(this.#identifier, this.#events, this.#stops, this.target, stopBeat, b2, ev);
                }
            }
            if (this.#controlEvents.length) {
                this.#chaseControls(b1, stopBeat, rates);
            }
        }

        // Read all playable leaf events in local beat window [b1, b2)
        while (i < events.length) {
            const ev = events[i++];
            if (ev[0] >= b2) break;

            // Skip structural/non-playable events handled elsewhere
            const type = ev[1];
            if (type === TYPES.sequence || type === TYPES.rate || type === TYPES.meter || type === TYPES.text) {
                continue;
            }

            // Deduplicate ramps already scheduled early by a previous frame's lookahead
            if (type === TYPES.control && this.#ramps && this.#ramps.params.length) {
                const addr = ev[2];
                if (addr >= 16 && addr < NOTE_ADDRESS) {
                    const ramps = this.#ramps;
                    const r     = ramps.params.indexOf(unpackParam(addr));
                    if (r >= 0 && ramps.events[r]) {
                        const matched = isRampAddress(addr) && matchesRamp(ramps, r, ev, addr);
                        ramps.events[r] = null;
                        if (matched) continue;
                    }
                }
            }

            readEvent(this.#identifier, this.#events, this.#stops, this.target, stopBeat, b2, ev);
        }

        // 1b. Look ahead past b2 for linear/exponential ramps spanning b2 (first control per param)
        const controlEvents = this.#controlEvents;
        if (controlEvents.length) {
            const paramCount = this.#controlParamCount;
            let c = getIndexAtBeat(controlEvents, b2);
            scratchParams.length = 0;

            while (c < controlEvents.length) {
                const ev = controlEvents[c++];
                if (ev[0] > stopBeat) break;

                const addr  = ev[2];
                const param = unpackParam(addr);
                if (scratchParams.includes(param)) continue;
                scratchParams.push(param);

                // Schedule only when this param's next control event is a linear or exponential ramp
                if (isRampAddress(addr)) {
                    if (!this.#ramps) this.#ramps = { params: [], events: [], beats: [], values: [], addrs: [] };
                    const ramps = this.#ramps;
                    const r     = ramps.params.indexOf(param);
                    if (r < 0 || !matchesRamp(ramps, r, ev, addr)) {
                        this.#events.writeControl(ev[0], this.target, addr, ev[3], ev[4] || 0);
                        setRamp(ramps, param, ev, addr);
                    }
                }

                // Exit early once every automated param in this sequence has been resolved
                if (scratchParams.length === paramCount) break;
            }
        }

        // 2. Drive active children overlapping local [b1, b2) via child.push()
        const seqEvents  = this.#sequenceEvents;
        const children   = this.#children;
        const frame      = this.#frame;
        const framecount = ++frame.count;
        let activeCount = 0;

        for (let s = 0; s < seqEvents.length; s++) {
            const seqEv = seqEvents[s];

            // Resolve child Sequence definition walking up `.parent`
            const childId  = seqEv[2];
            const childSeq = findSequence(this, childId);
            if (!childSeq) {
                throw new Error('Sequencer sequence #' + childId + ' not found in .sequences');
            }

            // Skip child sequence events outside this sequencer's local beat window [b1, b2)
            const childStart = seqEv[0];
            const rawStop    = seqEv[4] ? childStart + seqEv[4] : Infinity;
            const childStop  = rawStop < stopBeat ? rawStop : stopBeat;
            if (childStop <= b1 || childStart >= b2) continue;

            // Reuse active child across frames, or spawn once for this sequence event
            let child = children.get(seqEv);
            if (!child || child.sequence !== childSeq) {
                // Guard against cyclic or overly deep sequence nesting on spawn
                let depth = 1;
                for (let p = this; p; p = p.parent) {
                    if (++depth > MAX_DEPTH) {
                        throw new RangeError('Sequencer maximum nesting depth (' + MAX_DEPTH + ') exceeded');
                    }
                }

                // Stop any displaced child before replacing it
                if (child && child.startLocation !== undefined) {
                    this.#cutChild(child, b1);
                }

                // seqEv.transform is a live view over seqEv[5..] so it never needs re-syncing
                child = new Sequencer(
                    this,
                    this.#identifier,
                    this.#events,
                    childSeq,
                    seqEv[3] || this.target,
                    seqEv.transform || Transform.identity
                );
                child.start(childStart);
                children.set(seqEv, child);
            }

            // Sync live-editable sequence event bounds, target, and active framestamp
            child.startLocation = childStart;
            child.stopLocation  = childStop < Infinity ? childStop : undefined;
            child.target        = seqEv[3] || this.target;
            child.framestamp    = framecount;
            activeCount++;

            // Push cached local-beat frame into child via standard public .push()
            frame.b1    = b1;
            frame.b2    = b2;
            frame.chase = chase;
            child.push(frame);
        }

        // Evict any child whose sequence event ended or was deleted live
        if (children.size > activeCount) {
            for (const [ev, child] of children) {
                if (child.framestamp !== framecount) {
                    // Flush still-running child if its sequence event was deleted mid-playback
                    if (child.startLocation !== undefined) {
                        this.#cutChild(child, b1);
                    }
                    children.delete(ev);
                }
            }
        }

        // 3. Transform all slots written during this slice (own leaves, flushed
        //    stops, and all child events) in place into `this.parent` location space
        const origin = originLocation(this, rates, transform);
        transformEvents(this.#events, s0, this.#events.size, rates, transform, origin);
    }

    // Cut and flush a single running child at `localCut` via its public .stop()/.push()
    #cutChild(child, localCut) {
        const stopLoc = child.stopLocation;
        const cut     = stopLoc !== undefined && stopLoc < localCut ? stopLoc : localCut;
        const frame   = this.#frame;

        child.stop(cut);
        frame.b1    = cut;
        frame.b2    = cut;
        frame.chase = false;
        child.push(frame);
    }

    // Flush and stop all active children at `localCut` (for seek or scheduled stop)
    #stopChildrenAt(localCut) {
        const children = this.#children;
        if (!children.size) return;

        for (const child of children.values()) {
            if (child.startLocation !== undefined) {
                this.#cutChild(child, localCut);
            }
        }

        children.clear();
    }

    // Immediately and permanently stop all active children (for no-arg stop())
    #stopChildren() {
        const children = this.#children;
        if (!children.size) return;

        for (const child of children.values()) {
            child.stop();
        }

        children.clear();
    }

    #emitRange(startIndex, endIndex) {
        const count = endIndex - startIndex;
        if (count <= 0) return;

        const events = this.#events;

        // Single event needs no sorting
        if (count === 1) {
            const event = events.at(startIndex);
            Stream.push(this, event);
            event.release();
            return;
        }

        // Lazily allocate and grow scratch sort index array as needed
        let order = this.#order;
        if (!order || count > order.length) {
            let len = order ? order.length : 64;
            while (len < count) len <<= 1;
            order = this.#order = new Int32Array(len);
        }

        // Sort slot indices by (time, priority) and push pooled views in order
        for (let k = 0; k < count; k++) order[k] = startIndex + k;
        sortIndices(order, count, events);

        for (let k = 0; k < count; k++) {
            const event = events.at(order[k]);
            Stream.push(this, event);
            event.release();
        }
    }

    static from(parent, identifier, events, sequence, target, transform) {
        return new Sequencer(parent, identifier, events, sequence, target, transform);
    }
}
