/**
Polyphonic(transport, data)

```
const polyphonic = new Polyphonic(transport, {
    voice: {
        // Inherited from Graph
        nodes: [...],
        connections: [...],
        commands: [...],
        properties: {...},
        output: 'id',
    }
});
```

A Polyphonic is a polyphonic controller for multiple voice nodes. The `voice`
property describes an arbitrary node graph that is used to build and play
a voice node each time `Polyphonic.start()` is called.

For efficiency, voices are pooled and reused when they are idle.

The voice settings `nodes`, `connections`, `properties` and `output` are
inherited from Graph.
**/

import isDefined        from 'fn/is-defined.js';
import Stream           from 'fn/stream/stream.js';
import Pool             from '../modules/pool.js';
import AudioObject      from '../modules/audio-object.js';
import { connect, disconnect } from '../modules/connect.js';
import { constructors } from '../modules/nodes.js';
import Sink             from '../nodes/sink.js';
import Monophonic, { defaults as voiceDefaults } from '../nodes/monophonic.js';


const DEBUG      = globalThis.DEBUG;

// Global maximum number of voices Polyphonic will play at once, shared between
// all instances of polyphonic.
const MAXVOICES  = 80;

// Time difference below which two events are considered to be simultaneous, and
// voice stealing is prevented because the voice we are attempting ot steal was
// only just set up
const STEALGUARD = 0.005;

const define     = Object.defineProperties;

// Module-level voice cap shared across all Polyphonic instances per AudioContext
let maxVoices = MAXVOICES;

// Per-AudioContext registry of live Polyphonic instances, choked voices, and scratch scan slot
const instances = new WeakMap();
const choked    = new WeakSet();
const scan      = { count: 0, victim: null, owner: null };

function getInstances(context) {
    let set = instances.get(context);
    if (!set) {
        set = new Set();
        instances.set(context, set);
    }
    return set;
}

function isActive(voice) {
    return !choked.has(voice) && !Monophonic.isIdle(voice);
}


export default class Polyphonic extends AudioObject {
    #pitch;
    #detune;
    #modulation;
    #output;
    #voice;
    #monophonics;
    #connected = new WeakSet();
    #frames;
    #ready = Promise.resolve();

    constructor(transport, data = {}) {
        super(transport, undefined, 0);

        const { context } = transport;

        // You can't automate params until their nodes are connected, so sink them
        const sink       = new Sink(context);
        const pitch      = this.#pitch      = new ConstantSourceNode(context, { offset: 0 });
        const detune     = this.#detune     = new GainNode(context, { gain: 100 });
        const modulation = this.#modulation = new ConstantSourceNode(context, { offset: 0 });
        const output     = this.#output     = new GainNode(context, {
            gain:                  data.gain !== undefined ? data.gain :
                                   data.output !== undefined ? data.output : 1,
            channelCount:          2,
            channelCountMode:      'explicit',
            channelInterpretation: 'speakers'
        });

        // Wire pitch in semitones to detune in cents and sink things that need automation
        connect(pitch, detune, sink);
        connect(modulation, sink);

        // Expose instrument-level AudioParams directly on this object (keep .output() unshadowed)
        define(this, {
            pitch:      { value: pitch.offset,      enumerable: false },
            modulation: { value: modulation.offset, enumerable: false },
            gain:       { value: output.gain,       enumerable: true }
        });

        // Pool of monophonic voices; wired on checkout and disconnected when idle
        this.#monophonics = new Pool(Monophonic, Monophonic.isIdle, (monophonic) => {
            if (DEBUG) console.log('MONOPHONIC', monophonic);
            this.#connectVoice(monophonic);
        });

        // Disconnect finished voices on each transport frame so idle voices
        // cost zero audio CPU
        if (transport && transport.frames) {
            this.#frames = transport.frames.each(() => this.#frame());
        }

        // Start instrument-level control constants (only 2 for the whole instrument)
        pitch.start();
        modulation.start();

        // Register this instrument in the module-level voice budget for its AudioContext
        getInstances(context).add(this);

        // Set voice definition and kick off any async asset preloading (e.g. sample maps)
        this.voice = data.voice || voiceDefaults;
    }

    // Count active voices across all Polyphonic instances on context and pick the best steal victim
    static #scanVoices(context, preferredOwner, time) {
        const set       = instances.get(context);
        let activeCount = 0;
        let victim      = null;
        let victimOwner = null;
        let victimRank  = 4;
        let victimTime  = Infinity;

        if (set) {
            for (const owner of set) {
                const pool = owner.#monophonics;
                for (let i = 0; i < pool.length; i++) {
                    const v = pool[i];
                    if (!isActive(v)) continue;
                    activeCount++;

                    // Protect freshly started voices within STEALGUARD of time from being stolen
                    if (time - v.startTime < STEALGUARD) continue;

                    // Rank: 1) releasing ending <= time, 2) releasing earliest stopTime, 3) held earliest startTime
                    const hasStop = v.stopTime !== undefined;
                    const rank    = hasStop ? (v.stopTime <= time ? 1 : 2) : 3;
                    const keyTime = hasStop ? v.stopTime : v.startTime;

                    // Prefer lower rank, earlier time, then non-EOL voice on preferredOwner for zero-alloc reuse
                    const better = rank < victimRank
                        || (rank === victimRank && keyTime < victimTime)
                        || (rank === victimRank && keyTime === victimTime
                            && owner === preferredOwner && !v.EOL
                            && (victimOwner !== preferredOwner || victim.EOL));

                    if (better) {
                        victim      = v;
                        victimOwner = owner;
                        victimRank  = rank;
                        victimTime  = keyTime;
                    }
                }
            }
        }

        scan.count  = activeCount;
        scan.victim = victim;
        scan.owner  = victimOwner;
    }

    // Choke a victim voice on its owner and disconnect right away if already idle
    static #chokeVictim(owner, victim, time) {
        // Clear note id so stale stops cannot touch a choked victim
        victim.id = 0;
        victim.choke(time);
        choked.add(victim);
        if (Monophonic.isIdle(victim)) owner.#disconnectVoice(victim);
    }

    // Wire voice into shared detune, modulation (when used), and output buses
    #connectVoice(voice) {
        if (this.#connected.has(voice)) return;
        if (voice.detune)     connect(this.#detune,     voice.detune);
        if (voice.modulation) connect(this.#modulation, voice.modulation);
        connect(voice, this.#output);
        this.#connected.add(voice);
    }

    // Unwire an idle voice from detune, modulation, and output so Web Audio stops pulling it
    #disconnectVoice(voice) {
        if (!this.#connected.has(voice)) return;
        if (voice.detune)     disconnect(this.#detune,     voice.detune);
        if (voice.modulation) disconnect(this.#modulation, voice.modulation);
        disconnect(voice, this.#output);
        this.#connected.delete(voice);
    }

    #frame() {
        // Destroy retired EOL or over-cap ones and disconnect idle pooled ones
        const pool = this.#monophonics;
        let n = pool.length;
        while (n--) {
            const voice = pool[n];
            if (!Monophonic.isIdle(voice)) continue;

            // Tell voice owner it stopped in the last frame
            // This is guarded because it runs on every frame and will get called on all idle voices
            // Update this when you get linked list idle queueing working
            if (voice.startTime !== undefined) {
                Monophonic.reset(voice);
            }

            choked.delete(voice);
            this.#disconnectVoice(voice);

            if (voice.EOL || pool.length > maxVoices) {
                voice.destroy();
                pool.splice(n, 1);
            }
        }
    }

    /**
    .activeCount
    Number of currently active (playing or cued, non-choked) voices on this
    instrument.
    **/
    get activeCount() {
        const pool = this.#monophonics;
        let count = 0;
        for (let i = 0; i < pool.length; i++) {
            if (isActive(pool[i])) count++;
        }
        return count;
    }

    /**
    .poolSize
    Total number of voices currently allocated in this instrument's pool.
    **/
    get poolSize() {
        return this.#monophonics.length;
    }

    /**
    .get(name)
    Exposes the `'output'` gain bus for `AudioObject.connect()`.
    **/
    get(name) {
        if (name === 'output') return this.#output;
        return undefined;
    }

    /**
    .ready
    Promise resolving once all async voice assets (e.g. sample maps) are loaded.
    **/
    get ready() {
        return this.#ready;
    }

    /**
    .voice
    Get or set the voice definition for new polyphonic voices.
    **/
    set voice(object) {
        // Retire existing pooled voices before switching voice definition
        let n = this.#monophonics.length;
        let voice;
        while (voice = this.#monophonics[--n]) {
            // Keep active voices alive until done; disconnect and destroy idle ones immediately
            if (voice.status !== 'idle') {
                voice.EOL = true;
            }
            else {
                this.#disconnectVoice(voice);
                voice.destroy();
                this.#monophonics.splice(n, 1);
            }
        }

        this.#voice = object;

        // Preload voice node resources e.g. SampleMap src/buffers
        const context = this.context;
        const loads   = [];
        if (object && object.nodes) {
            for (const id in object.nodes) {
                const def  = object.nodes[id];
                const Node = def && constructors[def.type];
                if (Node && typeof Node.preloadData === 'function') {
                    loads.push(Node.preloadData(context, def.data));
                }
            }
        }

        this.#ready = loads.length ?
            Promise.all(loads) :
            Promise.resolve() ;
    }

    get voice() {
        return this.#voice;
    }

    /**
    .start(time, note = 60, gain = 1, offset = 0, id = 0)
    Checks out an idle voice from the pool (stealing the lowest-priority active
    voice when the module-level `Polyphonic.maxVoices` cap is reached), starts
    it at `time`, stamps it with `id` and `note`, and returns it.
    **/
    start(time = this.context.currentTime, note = 60, gain = 1, offset = 0, id = 0) {
        const context = this.context;

        // Prune finished EOL voices and displace any active voice sharing a duplicate u8 id
        let n = this.#monophonics.length;
        while (n--) {
            const v = this.#monophonics[n];
            if (v.EOL && Monophonic.isIdle(v)) {
                choked.delete(v);
                this.#disconnectVoice(v);
                v.destroy();
                this.#monophonics.splice(n, 1);
                continue;
            }

            // Displace duplicate u8 note id (removable once note ids become u32)
            if (id && v.id === id) {
                v.id = 0;
                if (!Monophonic.isIdle(v)) v.stop(time);
            }
        }

        let monophonic;

        // Enforce module-level MAXVOICES budget across all Polyphonic instances on context
        if (maxVoices < Infinity) {
            Polyphonic.#scanVoices(context, this, time);

            // Choke excess active voices first when maxVoices has been lowered live
            while (scan.count > maxVoices && scan.victim) {
                Polyphonic.#chokeVictim(scan.owner, scan.victim, time);
                Polyphonic.#scanVoices(context, this, time);
            }

            // At cap: steal best eligible victim, or drop note if all active voices are within STEALGUARD
            if (scan.count >= maxVoices) {
                const victim = scan.victim;
                const owner  = scan.owner;
                scan.victim  = null;
                scan.owner   = null;

                // All active voices were started within STEALGUARD of time: drop without setting up a voice
                if (!victim) return undefined;

                if (owner === this && !victim.EOL) {
                    monophonic = victim;
                    monophonic.choke(time);
                    Monophonic.reset(monophonic);
                }
                else {
                    Polyphonic.#chokeVictim(owner, victim, time);
                    monophonic = this.#monophonics.create(context, this.voice);
                }
            }
            else {
                scan.victim = null;
                scan.owner  = null;
                monophonic  = this.#monophonics.create(context, this.voice);
            }
        }
        else {
            monophonic = this.#monophonics.create(context, this.voice);
        }

        // Ensure voice is unmarked from choked, wired into the graph, and started
        choked.delete(monophonic);
        this.#connectVoice(monophonic);
        monophonic.id   = id;
        monophonic.name = note;
        return monophonic.start(time, note, gain, offset);
    }

    /**
    .stop(time, note, gain, id)

    Stops the active voice matching `id` (when `id` is non-zero), stops all
    active voices when neither `id` nor `note` is given, or stops the first
    active voice matching `note` (for unaddressed MIDI note-off events).

    Returns this.
    **/
    stop(time = this.context.currentTime, note, gain, id) {
        const pool = this.#monophonics;

        // Addressed note stop: match the active voice stamped with id
        if (id) {
            for (let i = 0; i < pool.length; i++) {
                const voice = pool[i];
                if (voice.id !== id || Monophonic.isIdle(voice)) continue;
                voice.stop(time);
                break;
            }
            return this;
        }

        // Stop all active notes when neither id nor note is given
        if (!isDefined(note)) {
            for (let i = 0; i < pool.length; i++) {
                const voice = pool[i];
                if (!Monophonic.isIdle(voice)) voice.stop(time);
            }
            return this;
        }

        // Unaddressed stop (e.g. raw MIDI noteoff, id === 0): match first active voice by note
        const monophonic = pool.find((monophonic) =>
            monophonic.name === note
            && monophonic.startTime !== undefined
            && (monophonic.stopTime === undefined || monophonic.stopTime > time)
        );

        if (monophonic) {
            monophonic.stop(time, note);

            // Make sure we don't try stopping it again (EOL voices are reaped once idle)
            delete monophonic.name;
        }
        else if (DEBUG) {
            console.log('No voice to stop?');
        }

        return this;
    }

    destroy() {
        super.destroy();
        const set = instances.get(this.context);
        if (set) set.delete(this);
        if (this.#frames) this.#frames.stop();
        this.#pitch.stop();
        this.#pitch.disconnect();
        this.#detune.disconnect();
        this.#modulation.stop();
        this.#modulation.disconnect();
        this.#output.disconnect();
        this.#monophonics.forEach((monophonic) => monophonic.destroy());
        this.#monophonics.length = 0;
        return this;
    }

    [Stream.$stop](time = this.context.currentTime) {
        const pool = this.#monophonics;
        for (let i = 0; i < pool.length; i++) {
            const voice = pool[i];
            // Skip idle voices and voices whose scheduled release has already passed
            if (Monophonic.isIdle(voice) || time >= voice.releaseTime) continue;
            voice.stop(time);
        }

        return super[Stream.$stop]();
    }

    /**
    Polyphonic.maxVoices
    Module-level limit on simultaneous active voices shared across all
    `Polyphonic` instances on the same `AudioContext`. Defaults to `64`.
    Set to `Infinity` to disable voice capping.
    **/
    static get maxVoices() {
        return maxVoices;
    }

    static set maxVoices(value) {
        if (typeof value !== 'number' || Number.isNaN(value) || value < 1) {
            throw new RangeError('Polyphonic.maxVoices must be a positive number or Infinity');
        }
        maxVoices = value;
    }

    static config = {
        gain: {
            min:     0,
            max:     2,
            default: 1,
            law:     'log-36db',
            display: 'db',
            unit:    'dB'
        }
    }
}

// Make properties enumerable
Object.defineProperties(Polyphonic.prototype, {
    voice: { enumerable: true }
});
