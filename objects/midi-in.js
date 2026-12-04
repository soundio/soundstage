
import Stream               from 'fn/stream/stream.js';
import { int7ToFloat, int7ToSignedFloat } from 'midi/bytes.js';
import { toSignedFloat }    from 'midi/message.js';
import { MIDIInputs }       from 'midi/ports.js';
import { packAddress }      from 'sequence/modules/event/address.js';
import { CURVES }           from 'sequence/modules/event/curves.js';
import { PARAMS }           from 'sequence/modules/event/params.js';
import { timeAtDomTime, contextTimeAtTime } from '../modules/context.js';
import Events               from '../modules/events.js';
import StageObject          from '../modules/stage-object.js';


const define = Object.defineProperties;

// Pre-pack pitch bend control address once
const PITCH_ADDRESS = packAddress(PARAMS.pitch, CURVES.set);


// Encode a 3-byte MIDI channel voice message into `events`, returning its index or -1 if ignored
function writeMessage(events, time, message, pitchBendRange) {
    const status = message[0] >> 4;

    switch (status) {
        // Note Off (0x80..0x8F)
        case 8:
            return events.writeStop(time, 0, message[1], int7ToFloat(message[2]), 0, 0);

        // Note On (0x90..0x9F): velocity 0 is treated as Note Off per MIDI spec
        case 9:
            return message[2] === 0 ?
                events.writeStop(time, 0, message[1], 0, 0, 0) :
                events.writeStart(time, 0, message[1], int7ToFloat(message[2]), 0, 0) ;

        // Control Change (0xB0..0xBF): MIDI CCs 1..127 map directly into PARAMNAMES
        case 11: {
            const cc = message[1];
            if (cc < 1 || cc > 127) return -1;
            // Balance (CC 8) and pan (CC 10) are signed -1..1 with 64 centred at 0
            const value = (cc === PARAMS.balance || cc === PARAMS.pan) ?
                int7ToSignedFloat(message[2]) :
                int7ToFloat(message[2]) ;
            return events.writeControl(time, 0, packAddress(cc, CURVES.set), value, 0);
        }

        // Pitch Bend (0xE0..0xEF): 14-bit signed float scaled to semitones
        case 14: {
            const value = toSignedFloat(message) * pitchBendRange;
            return events.writeControl(time, 0, PITCH_ADDRESS, value, 0);
        }

        // Ignore polytouch (10), program (12), channeltouch (13), and system realtime (15)
        default:
            return -1;
    }
}


/**
MIDIIn(transport, data)

A `StageObject` that translates incoming Web MIDI messages into Soundstage
`Event` streams. Exposes 17 event outputs matching `modules/io.js`:

- `output(0)` / `output('default')`: omni output receiving all 16 MIDI channels
- `output(1)`..`output(16)` / `output('1')`..`output('16')`: per-channel outputs

When `.port` is unset (`undefined`), listens to all connected MIDI input ports.
Setting `.port = id` filters input to that port (attaching automatically when it
connects).
**/

export default class MIDIIn extends StageObject {
    #events    = new Events(16, 256);
    #listening = new Set();
    #portId;
    #midiInputs;
    #onMessage;
    #onStateChange;

    constructor(transport, data = {}) {
        // 17 outputs: 0 ('default' omni) + 1..16 (MIDI channels 1..16)
        super(transport, undefined, 17);

        const ports = {};
        define(this, {
            ports: { value: ports }
        });

        // Default pitch bend range in semitones (GM standard ±2 semitones)
        this.pitchBendRange = 2;

        // Bound DOM listeners reused across all attached MIDIInput ports
        this.#onMessage = (e) => {
            const context = this.transport.context;
            // Convert DOM event timeStamp -> output time -> constant-delay AudioContext schedule time
            const time = typeof e.timeStamp === 'number' && typeof context.getOutputTimestamp === 'function' ?
                contextTimeAtTime(context, timeAtDomTime(context, e.timeStamp)) :
                context.currentTime ;
            this.receive(e.data, time);
        };

        this.#onStateChange = (e) => {
            const port = e.port || e.target;
            if (port && port.state !== 'connected') {
                this.#detachPort(port);
                delete this.ports[port.id];
            }
        };

        // Apply initial data (e.g. port, pitchBendRange) before attaching discovered ports
        if (data) StageObject.assign(this, data);

        // Subscribe to Web MIDI input ports when supported by the runtime
        if (globalThis.navigator && typeof globalThis.navigator.requestMIDIAccess === 'function') {
            this.#midiInputs = new MIDIInputs().each((port) => this.addPort(port));
        }
    }

    // Attach midimessage and statechange listeners to a single MIDIInput port
    #attachPort(port) {
        if (!port || this.#listening.has(port)) return;
        port.addEventListener('midimessage', this.#onMessage);
        port.addEventListener('statechange', this.#onStateChange);
        this.#listening.add(port);
    }

    // Remove listeners from a single MIDIInput port
    #detachPort(port) {
        if (!port || !this.#listening.has(port)) return;
        port.removeEventListener('midimessage', this.#onMessage);
        port.removeEventListener('statechange', this.#onStateChange);
        this.#listening.delete(port);
    }

    // Reconcile active port listeners whenever .port changes or a new port connects
    #syncPorts() {
        const targetId = this.#portId;

        // Detach any port that no longer matches the selected targetId
        for (const port of this.#listening) {
            if (targetId && port.id !== targetId) this.#detachPort(port);
        }

        // Attach matching connected ports (all ports when targetId is unset)
        for (const id in this.ports) {
            const port = this.ports[id];
            if (port && port.state === 'connected' && (!targetId || id === targetId)) {
                this.#attachPort(port);
            }
        }
    }

    /**
    .addPort(port)
    Registers a connected Web MIDI `MIDIInput` port (or mock port) and attaches
    listeners if it matches the active `.port` filter.
    **/
    addPort(port) {
        if (!port || !port.id) return this;
        this.ports[port.id] = port;
        if (!this.#portId || this.#portId === port.id) {
            this.#attachPort(port);
        }
        return this;
    }

    /**
    .receive(message, time = context.currentTime)
    Translates a raw MIDI message byte array (`Uint8Array` or `Array`) into a
    Soundstage `Event` and pushes it synchronously to `output(0)` (omni) and the
    matching channel output `output(1..16)`.
    **/
    receive(message, time = this.transport.context.currentTime) {
        if (!message || message.length < 2) return this;
        // Ignore system realtime / sysex bytes (>= 0xF0) that have no channel nibble
        if (message[0] < 0x80 || message[0] >= 0xF0) return this;

        const channel = (message[0] & 0x0F) + 1;
        const omni    = this[0];
        const chan    = this[channel];
        const hasOmni = omni && omni[0];
        const hasChan = chan && chan[0];

        // Skip encoding entirely when neither omni nor channel output has consumers
        if (!hasOmni && !hasChan) return this;

        // Write into private Events buffer, push synchronously, and release view immediately
        const events = this.#events;
        events.size  = 0;
        const index  = writeMessage(events, time, message, this.pitchBendRange);
        if (index < 0) return this;

        const ev = events.at(index);
        if (hasOmni) Stream.push(omni, ev);
        if (hasChan) Stream.push(chan, ev);
        ev.release();
        events.size = 0;

        return this;
    }

    /**
    .port
    Selected Web MIDI input port `id`, or `undefined` to listen to all connected
    MIDI input ports. May be set before ports have enumerated.
    **/
    get port() {
        return this.#portId;
    }

    set port(id) {
        // Accept a MIDIInput port object or string id; empty/null switches back to omni port mode
        if (id && typeof id === 'object') {
            this.#portId = id.id || undefined;
            if (typeof id.addEventListener === 'function') this.addPort(id);
        }
        else {
            this.#portId = id || undefined;
        }
        this.#syncPorts();
    }

    /**
    .toJSON()
    Serialises `MIDIIn` including `.port` when set (bypassing the
    `AudioWorkletNode.port` blacklist in `enumerableToJSON`).
    **/
    toJSON() {
        const json = super.toJSON();
        if (this.#portId !== undefined) json.port = this.#portId;
        return json;
    }

    /**
    .destroy()
    Detaches all MIDI port listeners, stops port discovery, and tears down all
    output streams.
    **/
    destroy() {
        for (const port of this.#listening) {
            port.removeEventListener('midimessage', this.#onMessage);
            port.removeEventListener('statechange', this.#onStateChange);
        }
        this.#listening.clear();

        if (this.#midiInputs) {
            this.#midiInputs.stop();
            this.#midiInputs = null;
        }

        this.#events.size = 0;
        return super.destroy();
    }
}

define(MIDIIn.prototype, {
    port:           { enumerable: true },
    pitchBendRange: { enumerable: true, writable: true }
});
