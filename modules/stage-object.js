
import Data              from 'fn/data.js';
import Signal            from 'fn/signal.js';
import Stream            from 'fn/stream/stream.js';
import isMutableProperty from 'fn/is-mutable-property.js';
import toDashCase        from 'fn/to-dash-case.js';
import { TYPES }         from 'sequence/modules/event/types.js';
import { CURVES }        from 'sequence/modules/event/curves.js';
import { NOTE_ADDRESS, unpackParam, unpackCurve } from 'sequence/modules/event/address.js';
import { toParamName }   from 'sequence/modules/event/params.js';
import { t60 }           from './constants.js';
import Event             from './events/event.js';
import enumerableToJSON  from './object/enumerable-to-json.js';
import ParamSignal       from './param-signal.js';
import { isAudioParamLike, isAudioParam, schedulers } from './param.js';


const define = Object.defineProperties;


/**
StageObject(transport, data, outputs = 0)

Base class for objects in a Soundstage graph. Extends `Stream.Consumer` so the
object itself is its default event input (`.push(event)`). Event outputs are
created on non-enumerable numeric properties (`this[0]`, `this[1]`, ...) when
`outputs > 0`, plus a lazy `.monitor` stream tapping pushed events.
**/

function createOutputStream(name, object) {
    const stream = new Stream();
    stream.object = object;
    stream.io     = name;
    return stream;
}

export default class StageObject extends Stream.Consumer {
    #parameters;
    #monitor;

    get monitor() {
        return this.#monitor || (
            this.#monitor = createOutputStream('monitor', this)
        );
    }

    constructor(transport, data, outputs = 0) {
        super();

        define(this, {
            // Define type as an immutable property
            type: { value: toDashCase(this.constructor.name), enumerable: true },
            // An odd one - to support data observer proxies returning proxies
            // from properties, the property must be writable or configurable.
            // TODO: Really this is a problem that should be addressed in
            // fn/data.js, but there is not a good answer to this...
            transport: { value: transport, configurable: true },
            context:   { value: transport.context, configurable: true }
        });

        // Outputs on non-enumerable numbered indexes
        while (outputs--) define(this, {
            [outputs]: { value: createOutputStream(outputs, this) }
        });

        // Apply initial data
        if (data) StageObject.assign(this, data);
    }

    /**
    .push(event)
    Dispatches a pooled `Event` view in AudioContext time onto this object:
    - `start`   -> `this.start(time, pitch, gain, offset, id)`
    - `stop`    -> `this.stop(time, pitch, gain, id)`
    - `control` -> AudioParam scheduler or property assignment
    **/
    push(event) {
        let time = event[0];

        switch (event[1]) {
            case TYPES.start: {
                // Skip targets that cannot start notes
                if (typeof this.start !== 'function') {
                    console.warn(`StageObject dropped event ${ event }, cannot call .start()`);
                    break;
                }

                const context = this.context;
                const pitch   = event[2];
                const gain    = event[3];
                const id      = event.events.u8[Event.BYTES * event.index + 23];

                // If time is before currentTime, clamp to currentTime and pass offset
                const offset = time < context.currentTime ?
                    context.currentTime - time :
                    0 ;
                if (offset) time = context.currentTime;

                // Forward id so instruments manage their own voice lifecycle
                this.start(time, pitch, gain, offset, id);

                // Push to monitor stream
                if (this.#monitor) Stream.push(this.#monitor, event);
                break;
            }

            case TYPES.stop: {
                // Skip targets that cannot stop notes
                if (typeof this.stop !== 'function') {
                    console.warn(`StageObject dropped event ${ event }, cannot call .stop()`);
                    break;
                }

                const pitch = event[2];
                const gain  = event[3];
                const id    = event.events.u8[Event.BYTES * event.index + 23];

                // Forward id (id > 0 for addressed voice stop, id === 0 for pitch-matched MIDI stop)
                this.stop(time, pitch, gain, id);

                // Push to monitor stream
                if (this.#monitor) Stream.push(this.#monitor, event);
                break;
            }

            case TYPES.control: {
                const addr = event[2];
                // Reserved note-id control (0xFF00..0xFFFF) — per-note expression
                if (addr >= NOTE_ADDRESS) break;

                // Ignore unknown object properties
                const name = toParamName(unpackParam(addr));
                if (!name || !(name in this)) {
                    console.warn(`StageObject dropped event ${ event }, no property .${ name }`);
                    break;
                }

                const curve    = unpackCurve(addr);
                const value    = event[3];
                const duration = event[4];
                const param    = this[name];

                // Schedule AudioParam automation and invalidate its signal
                if (isAudioParamLike(param)) {
                    // Ignore curve events until pre-registered curve ids exist
                    if (curve === CURVES.curve) break;
                    // Schedule automation
                    schedulers[curve](param, time, value, duration);
                    // Update reactive data
                    if (param.signal) {
                        param.signal.invalidateUntil(
                            curve === CURVES.target ?
                                time + duration * t60 :
                                time + duration
                        );
                    }
                }
                // Plain property: only 'set' assignments apply
                else if (curve === CURVES.set) this[name] = value;

                // Push to monitor stream
                if (this.#monitor) Stream.push(this.#monitor, event);
                break;
            }
        }
    }

    /**
    .parameters
    List of addressable parameters, composed of enumerable properties of object.
    Returns an array of objects of the form `{ object, name, value, index }`.
    Addressable parameters may be addressed by index when sending events. This
    list may be overridden by objects that inherit from StageObject.
    **/
    get parameters() {
        if (this.#parameters) return this.#parameters;

        const parameters = this.#parameters = [];

        // Pick up all enumerable properties
        let name, value, type, signal;
        for (name in this) {
            // Skip fn/stream negative input keys (-1, -2, ...)
            if (name[0] === '-') continue;

            value = this[name];
            type  = typeof value;

            // Reject methods and symbols
            if (type === 'function') continue;
            if (type === 'symbol') continue;
            if (globalThis.AudioBuffer && value instanceof AudioBuffer) continue;

            // It's an AudioParam
            if (value && isAudioParamLike(value)) {
                signal = new ParamSignal(this.context, value);
                signal.name = name;
            }
            // It's a property
            else {
                if (!isMutableProperty(name, this)) continue;
                signal = Signal.fromProperty(name, this);
            }

            signal.index = parameters.length;
            parameters.push(signal);
        }

        return parameters;
    }

    destroy() {
        // Detach upstream inputs from this consumer
        this[Stream.$stop]();

        // Stop numbered output streams
        let n = -1;
        while (this[++n]) this[n][Stream.$stop]();

        // Stop lazy monitor stream if created
        if (this.#monitor) this.#monitor[Stream.$stop]();

        return this;
    }

    toJSON() {
        return enumerableToJSON(this);
    }

    static assign(object, data) {
        let name;
        for (name in data) {
            if (name === 'id' || name === 'type' || name === 'style') continue;
            if (name === 'data') throw new Error('ASSIGNING DATA');
            try {
                // If object[name] is an AudioParam
                if (isAudioParam(object[name])) {
                    object[name].value = data[name];

                    // If object is a proxy clearly we expect the change to be
                    // observed, so invalidate the signal where there is one.
                    // Nasty that this kind of logic is leaking through to here.
                    if (Data.of(object) === object && object[name].signal) {
                        object[name].signal.invalidateUntil();
                    }
                }
                // If both are non-null objects, recursively apply nested data
                else if (object[name] && data[name] && typeof object[name] === 'object' && typeof data[name] === 'object') {
                    StageObject.assign(object[name], data[name]);
                }
                // Otherwise just assign the property
                else {
                    object[name] = data[name];
                }
            }
            catch(e) {
                console.warn('StageObject property "' + name + '" not assigned');
            }
        }

        return object;
    }
}

// Mask Stopable.prototype.stop so non-playable StageObjects (Gain, Filter, etc.)
// do not treat incoming note-off events as stream teardown; use [Stream.$stop]() / destroy()
define(StageObject.prototype, {
    stop: { value: undefined, writable: true, configurable: true }
});
