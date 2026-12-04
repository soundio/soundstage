
import Sequence       from 'sequence/modules/sequence.js';
import Events         from './events.js';
import NoteIdentifier from './events/note-identifier.js';
import Sequencer      from './sequencer.js';
import StageObject    from './stage-object.js';
import StatusSignal   from './status-signal.js';


const define                   = Object.defineProperties;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;


/**
SequenceObject(transport, data = {})

A `StageObject` that mixes in `Sequence` (`.events`, `.sequences`, `.add()`,
`.createEvent()`, `.createSequence()`, `.getSequence()`, etc.) with built-in
playback via an internal `Sequencer`, `Events` buffer, and `NoteIdentifier`.

Inheritance / mixin note:
`SequenceObject` extends `StageObject` directly so every stage object shares
one clean `StageObject` prototype hierarchy. `Sequence` (which extends
`fn/id.js`) is mixed in via `new Sequence(events, sequences, this)` and its
prototype methods and symbols (`[Symbol.iterator]` + brand symbol) are copied
onto `SequenceObject.prototype` so `instanceof Sequence` also holds.

The internal `Sequencer` stream is exposed directly as `output(0)`, so piping
`sequenceObject.output(0)` to downstream objects (or to a `Distributor` in
`Soundstage`) delivers pooled `Event` views in AudioContext seconds.
**/

export default class SequenceObject extends StageObject {
    // Private 24-byte Events buffer owned by this sequencer object
    #events;
    // Per-target voice id allocator shared across nested child sequences
    #identifier;
    // Core Sequencer stream (exposed directly as output(0))
    #sequencer;
    // Reactive StatusSignal ('idle' | 'cued' | 'running') backed by startTime/stopTime
    #status;
    // Per-frame consumer that resets #events.size before #sequencer reads
    #releaseFrame;
    // Local stop/cue beat so .start() without beat resumes where playback left off
    #beat = 0;

    constructor(transport, data = {}) {
        const { events = [], sequences = [], ...rest } = data;

        // Create private playback pipeline (sequence reference bound right after super())
        const eventsBuf  = new Events();
        const identifier = new NoteIdentifier();
        const sequencer  = new Sequencer(transport, identifier, eventsBuf, null, 0);

        // Initialise StageObject on prototype chain, exposing #sequencer as output(0)
        super(transport, rest);

        this.#events     = eventsBuf;
        this.#identifier = identifier;
        this.#sequencer  = sequencer;
        this.#status     = new StatusSignal(transport.context, this);

        // Mix in Sequence (.events, .sequences) and bind sequencer to this Sequence
        new Sequence(events, sequences, this);
        sequencer.sequence = this;
        sequencer.object   = this;
        sequencer.io       = 0;

        // Define non-enumerable output 0 (#sequencer) and timestamps read by StatusSignal
        define(this, {
            0:         { value: sequencer },
            startTime: { value: undefined, writable: true },
            stopTime:  { value: undefined, writable: true }
        });

        // Reset private Events slot count at the top of each frame before
        // #sequencer writes (avoids sweeping global pools used by sibling buffers)
        if (transport && transport.frames) {
            this.#releaseFrame = transport.frames.each(() => {
                this.#events.size = 0;
            });
            transport.frames.pipe(this.#sequencer);
        }
    }

    /**
    .status
    Reactive playback status (`'idle'`, `'cued'`, `'running'`, or `'done'`).
    **/
    get status() {
        return this.#status === 'done' ? 'done' : this.#status.value;
    }

    // TEMPORARY support stopable setting done status
    set status(value) {
        if (value === 'done') this.#status = value;
    }

    /**
    .beat
    Current local beat position. While running, returns the live sequence beat;
    while idle, returns the saved stop/cue beat. Setting `.beat` cues when idle
    or seeks immediately when running.
    **/
    get beat() {
        if (this.#sequencer.startLocation !== undefined && this.transport.status !== 'idle') {
            return this.#sequencer.beatAtLocation(this.transport.beat);
        }
        return this.#beat;
    }

    set beat(beat) {
        if (typeof beat !== 'number') {
            throw new Error(`SequenceObject attempt to set .beat - not a number (${ beat })`);
        }

        // Idle: update saved cue point; running: seek immediately at currentTime
        if (this.#sequencer.startLocation === undefined) {
            this.#beat = beat;
            this.#sequencer.seek(0, beat);
        }
        else {
            this.seek(this.transport.context.currentTime, beat);
        }
    }

    /**
    .start(time = context.currentTime, beat = this.beat)
    Starts playback of this sequence at `time`, resuming from its saved stop/cue
    beat when `beat` is omitted. Auto-starts `transport` if it is currently idle,
    or joins in at `transport.beatAtTime(time)` if `transport` is already running.
    **/
    start(time = this.transport.context.currentTime, beat = this.#beat) {
        const transport = this.transport;
        const idle      = transport.status === 'idle';
        const loc       = idle ? transport.beat : transport.beatAtTime(time);

        // Update timestamps and invalidate reactive .status signal
        this.startTime = time;
        this.stopTime  = undefined;
        this.#status.invalidateUntil(time);

        // Anchor #sequencer before starting transport so the initial frame hits it
        this.#sequencer.start(loc, beat);
        if (idle) transport.start(time);
        return this;
    }

    /**
    .stop(time = context.currentTime)
    Stops playback of this sequence at `time`, recording the local stop beat so
    a subsequent `.start()` resumes where it left off. Leaves `transport` running
    so other objects on the stage are unaffected.
    **/
    stop(time = this.transport.context.currentTime) {
        // Ignore stop when sequencer is already idle
        if (this.#sequencer.startLocation === undefined) return this;

        const transport = this.transport;
        const loc       = transport.status === 'idle' ?
            transport.beat :
            transport.beatAtTime(time) ;

        // Save local stop beat for seamless resume on next start()
        this.#beat = this.#sequencer.beatAtLocation(loc);

        // Update stop timestamp and invalidate reactive .status signal
        this.stopTime = time > this.startTime ? time : this.startTime ;
        this.#status.invalidateUntil(this.stopTime);

        // Flush active/cued note stops at loc without stopping transport
        this.#sequencer.stop(loc);
        return this;
    }

    /**
    .seek(time = context.currentTime, beat = 0)
    Jumps playback to local `beat` at `time`, or updates the saved cue point
    when idle.
    **/
    seek(time = this.transport.context.currentTime, beat = 0) {
        this.#beat = beat;

        // Idle: update cued startBeat without starting
        if (this.#sequencer.startLocation === undefined) {
            this.#sequencer.seek(0, beat);
            return this;
        }

        const transport = this.transport;
        const loc       = transport.status === 'idle' ?
            transport.beat :
            transport.beatAtTime(time) ;

        this.#sequencer.seek(loc, beat);
        return this;
    }

    /**
    .destroy()
    Detaches from `transport.frames`, flushes active stops, and tears down all
    input and output streams.
    **/
    destroy() {
        // Detach per-frame buffer reset consumer
        if (this.#releaseFrame) this.#releaseFrame.stop();
        // StageObject.destroy() stops output(0) (#sequencer), flushing active stops
        return super.destroy();
    }
}

// Mix Sequence prototype methods and symbols ([Symbol.iterator], brand) onto
// SequenceObject.prototype without overwriting StageObject or SequenceObject members
for (const key of Reflect.ownKeys(Sequence.prototype)) {
    if (key === 'constructor' || key in SequenceObject.prototype) continue;
    Object.defineProperty(
        SequenceObject.prototype,
        key,
        getOwnPropertyDescriptor(Sequence.prototype, key)
    );
}
