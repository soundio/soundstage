
import Data              from 'fn/data.js';
import Signal            from 'fn/signal.js';
import Stream            from 'fn/stream/stream.js';
import isMutableProperty from 'fn/is-mutable-property.js';
import toDashCase        from 'fn/to-dash-case.js';
import DefaultInput      from './object/default-input.js';
import enumerableToJSON  from './object/enumerable-to-json.js';
import ParamSignal       from './param-signal.js';
import { IO, toInOutNumber, toInOutName } from './io.js';
import { isAudioParamLike, isAudioParam } from './param.js';


const define = Object.defineProperties;

// Hot pass-through stream used for lazily-created monitor outputs
class PassStream extends Stream {
    push(value) {
        Stream.push(this, value);
    }
}


function createInOut(object, id, isInput) {
    return isInput && id === 0 ?
        new DefaultInput(object.transport && object.transport.context, object) :
        new Stream() ;
}

function registerInOutStream(object, map, id, stream) {
    stream.object = object;
    stream.io     = id;
    map.set(id, stream);
}

function initInOuts(object, map, spec, isInput) {
    if (!spec) return;

    if (typeof spec === 'number') {
        const count = spec > 256 ? 256 : spec;
        for (let id = 0; id < count; id++) {
            registerInOutStream(object, map, id, createInOut(object, id, isInput));
        }
        return;
    }

    if (Array.isArray(spec)) {
        for (let i = 0; i < spec.length; i++) {
            const id = toInOutNumber(spec[i]);
            registerInOutStream(object, map, id, createInOut(object, id, isInput));
        }
        return;
    }

    if (typeof spec === 'object') {
        for (const [key, value] of Object.entries(spec)) {
            // Ignore legacy metadata keys from pre-registry objects
            if (key === 'size' || key === 'names') continue;
            if (!value) continue;

            const id     = toInOutNumber(key);
            const stream = value === true ?
                createInOut(object, id, isInput) :
                value ;

            registerInOutStream(object, map, id, stream);
        }
    }
}


/**
StageObject(transport, data, inputs = 1, outputs = 1)

Base class for objects in a Soundstage graph. Event inputs and outputs are
declared explicitly and addressed by 1-byte IO number or registered name
(see `modules/io.js`):

- `inputs` / `outputs` may be:
  - an array of IO names/numbers, e.g. `['default', 'chords']`
  - an object mapping IO names/numbers to stream instances (or `true` for default),
    e.g. `{ default: customInput, clock: clockStream }`
  - a count (`0`, `1`, ...) for compatibility (`1` declares `'default'` / `0`)
**/

export default class StageObject {
    #inputs  = new Map();
    #outputs = new Map();
    #parameters;

    constructor(transport, data, inputs = 1, outputs = 1) {
        define(this, {
            // Define type as an immutable property
            type: { value: toDashCase(this.constructor.name), enumerable: true },
            // An odd one - to support data observer proxies returning proxies
            // from properties, the property must be writable or configurable.
            // TODO: Really this is a problem that should be addressed in
            // fn/data.js, but there is not a good answer to this...
            transport: { value: transport, configurable: true }
        });

        // Declare event input and output streams
        initInOuts(this, this.#inputs,  inputs,  true);
        initInOuts(this, this.#outputs, outputs, false);

        // Apply initial data
        if (data) StageObject.assign(this, data);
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
            value = this[name];
            type  = typeof value;

            // Reject methods and symbols
            if (type === 'function') continue;
            if (type === 'symbol') continue;
            if (globalThis.AudioBuffer && value instanceof AudioBuffer) continue;

            // It's an AudioParam
            if (value && isAudioParamLike(value)) {
                signal = new ParamSignal(this.transport.context, value);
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

    /**
    .inputs
    Returns an array of declared input names.
    **/
    get inputs() {
        return Array.from(this.#inputs.keys(), toInOutName);
    }

    /**
    .outputs
    Returns an array of declared output names.
    **/
    get outputs() {
        return Array.from(this.#outputs.keys(), toInOutName);
    }

    /**
    .input(i = 0)
    Returns the declared input stream for `i` (1-byte IO number or registered
    name), or `null` if no such input is declared.
    **/
    input(i = 0) {
        return this.#inputs.get(toInOutNumber(i)) || null;
    }

    /**
    .output(o = 0)
    Returns the declared output stream for `o` (1-byte IO number or registered
    name), or `null` if no such output is declared.
    **/
    output(o = 0) {
        const id   = toInOutNumber(o);
        let stream = this.#outputs.get(id);

        // Lazily expose 'monitor' (25) as a pass-through tap of input(0) when not explicitly declared
        if (!stream && id === IO.monitor) {
            const input = this.#inputs.get(0);
            if (input) {
                stream = new PassStream();
                registerInOutStream(this, this.#outputs, id, stream);
                input.pipe(stream);
            }
        }

        return stream || null;
    }

    destroy() {
        for (const stream of this.#inputs.values())  if (stream.stop) stream.stop();
        for (const stream of this.#outputs.values()) if (stream.stop) stream.stop();
        this.#inputs.clear();
        this.#outputs.clear();
        return this;
    }

    toJSON() {
        return enumerableToJSON(this);
    }

    static getInputs(object) {
        return object.#inputs;
    }

    static getOutputs(object) {
        return object.#outputs;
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
