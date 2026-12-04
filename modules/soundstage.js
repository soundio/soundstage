
import Data           from 'fn/data.js';
import get            from 'fn/get.js';
import nothing        from 'fn/nothing.js';
import toDashCase     from 'fn/to-dash-case.js';
import Transport      from './transport.js';
import StageObject    from './stage-object.js';
import AudioObject    from './audio-object.js';
import SequenceObject from './sequence-object.js';
import Distributor    from './distributor.js';
import { createContext, timeAtDomTime, domTimeAtTime } from './context.js';
import { log }        from './log.js';


const assign  = Object.assign;
const define  = Object.defineProperties;
const version = '0.1';
const types   = {};


function generateId(objects) {
    let id = 0;
    // Find lowest unused positive integer id
    while (++id && objects.find((node) => node.id === id));
    return id;
}

function createBusGain(context) {
    const node = context.createGain();
    // Keep 'max' so stereo sums normally while multi-channel mergers pass through
    node.channelCountMode      = 'max';
    node.channelInterpretation = 'speakers';
    return node;
}

function localId(stage, object) {
    // Inside a stage, the stage itself is always addressed as 0 regardless of
    // any external id assigned to it by an enclosing outer stage
    if (object === stage) return 0;
    return stage.objects.includes(object) ? object.id : undefined ;
}

function getPipesFromObject(stage, pipes, inputObject) {
    const inId = localId(stage, inputObject);

    // Walk upstream outputs piped directly into inputObject (fn/stream negative keys -1, -2, ...)
    let i = 0, output;
    while (output = inputObject[--i]) {
        // Skip internal streams (e.g. transport.frames) or objects from an outer stage
        const outId = output.object && localId(stage, output.object);
        if (outId === undefined) continue;
        pipes.push(outId, output.io, inId, 0);
    }

    return pipes;
}

function getPipesFromObjects(stage, objects) {
    const pipes = getPipesFromObject(stage, [], stage);
    for (let i = 0; i < objects.length; i++) {
        getPipesFromObject(stage, pipes, objects[i]);
    }
    return pipes;
}

function getConnectionsFromObject(connections = [], object) {
    const objectConnections = AudioObject.getConnections(object);
    if (objectConnections) connections.push.apply(connections, objectConnections);
    return connections;
}

function getConnectionsFromObjects(stageConnections, objects) {
    const connections = stageConnections.slice();
    return objects.reduce(getConnectionsFromObject, connections);
}

function destroy(object) {
    object.destroy();
}


/**
Soundstage(context = createContext(), data = {})

Root stage graph and sequence container. Extends `SequenceObject` (and therefore
`Sequence` and `StageObject`), owning a `Transport` (or accepting a pre-built
`Transport` as its first argument when nested), a list of child `objects`,
an internal `Distributor` fed by `this.output(0)` to route targeted sequence
events by id, and a built-in audio output bus addressed as virtual object
`id: 0` (connected to `context.destination` by default).

Virtual object `0` conventions:
- Event target `0` routes to `stage` itself (e.g. automating `stage.gain`).
- Audio connection `[childId, outIdx, 0, inIdx]` routes child audio into the
  stage's master output bus (`#output`).
- Audio connection `[0, outIdx, childId, inIdx]` routes stage audio input
  (`#input`, created lazily) into a child object.
- Outside the stage (when nested), `.get('input')` and `.get('output')` expose
  `#input` and `#output` with standard external polarity.
**/

export default class Soundstage extends SequenceObject {
    #distributor;
    #input       = null;
    #output      = null;
    #connections = [];
    #outputTarget;

    constructor(context = createContext(), data = {}) {
        const {
            name        = '',
            gain,
            objects     = [],
            pipes       = [],
            connections = [],
            events      = [],
            sequences   = []
        } = data;

        // Create stage Transport (or accept a pre-built Transport directly)
        const transport = context && context.frames ? context : new Transport(context);
        context = transport.context;

        super(transport, { events, sequences });

        // Create built-in master output bus (id: 0) connected to context.destination
        if (context && typeof context.createGain === 'function') {
            this.#output = createBusGain(context);
            if (context.destination) this.#output.connect(context.destination);
            this.gain = this.#output.gain;
            if (gain !== undefined) this.gain.value = gain;
        }

        // Internal sink target passed to child.connect() when connecting child -> 0
        this.#outputTarget = {
            id: 0,
            get: (port) => port === 'input' ? this.#output : undefined
        };

        define(this, {
            name:    { value: name, enumerable: true, writable: true },
            // An odd one - to support data observer proxies returning proxies
            // on 'get', a property must be writable or configurable. TODO: Really
            // this is a problem that should be addressed in fn/data.js
            objects: { value: [], enumerable: true, writable: true }
        });

        // Pipe root sequencer output [0] into Distributor for target-id routing
        this.#distributor = new Distributor(this.objects, this);
        this[0].pipe(this.#distributor);

        // Create initial stage objects
        for (let i = 0; i < objects.length; i++) {
            const objectData = objects[i];
            this.createObject(objectData.type, objectData, objectData.id);
        }

        // Wire initial event pipes [outId, outIo, inId, inIo, ...]
        for (let n = 0; n < pipes.length; n += 4) {
            this.createPipe(pipes[n], pipes[n + 1], pipes[n + 2], pipes[n + 3]);
        }

        // Wire initial audio connections [outId, outIndex, inId, inIndex, ...]
        for (let c = 0; c < connections.length; c += 4) {
            this.createConnection(connections[c], connections[c + 1], connections[c + 2], connections[c + 3]);
        }
    }

    /**
    .timeAtDomTime(domTime)
    Converts a DOMHighResTimeStamp (`performance.now()` or `event.timeStamp`)
    to AudioContext output time, applying `config.latencyCompensationOffset`.
    **/
    timeAtDomTime(domTime) {
        return timeAtDomTime(this.context, domTime);
    }

    /**
    .domTimeAtTime(time)
    Converts an AudioContext output `time` to a DOMHighResTimeStamp
    (`performance.now()` domain), accounting for `config.latencyCompensationOffset`.
    **/
    domTimeAtTime(time) {
        return domTimeAtTime(this.context, time);
    }

    /**
    .get(name)
    Exposes the stage's external audio `'input'` (lazily created) and `'output'`
    buses so a `Soundstage` can also be connected as a nested audio object.
    **/
    get(name) {
        if (name === 'output') return this.#output || undefined;
        if (name === 'input') {
            if (!this.#input && this.context && typeof this.context.createGain === 'function') {
                this.#input = createBusGain(this.context);
            }
            return this.#input || undefined;
        }
        return undefined;
    }

    /**
    .getObject(id)
    Returns the stage object matching `id` (`0` returns `this`), or `undefined`
    if not found.
    **/
    getObject(id) {
        if (id === 0) return this;
        return this.objects.find((object) => object.id === id);
    }

    /**
    .createObject(type, data = {}, id)
    Instantiates a registered stage object of `type`, assigns `id` (auto-generated
    when omitted) and `style`, appends it to `.objects`, and returns it.
    **/
    createObject(type, data = {}, id = generateId(this.objects)) {
        // Guard against unregistered object types
        if (!types[type]) {
            throw new Error('Soundstage.createObject() cannot create object of unregistered type "' + type + '"');
        }

        // Enforce singleton for audio-in
        if (type === 'audio-in' && this.objects.find((object) => object.type === 'audio-in')) {
            throw new Error('Soundstage.createObject() only 1 audio-in object allowed');
        }

        const stage  = Data.objectOf(this);
        const object = new types[type](stage.transport, data);

        // Assign stage identity and layout metadata
        define(object, {
            id:    { value: id, enumerable: true },
            // TEMP: Support sound.io UI which attaches style to objects
            style: { value: data.style || {}, writable: true }
        });

        // Operate on Data proxy of objects so that changes are observed
        Data.of(stage.objects).push(object);

        log('Soundstage', 'createObject', type);
        return object;
    }

    /**
    .createPipe(outputObject, outputIo = 0, inputObject, inputIo = 0)
    Pipes an event output stream of `outputObject` (object or id; `0` is stage)
    to an event input stream of `inputObject` (object or id; `0` is stage).
    Returns `this`.
    **/
    createPipe(outputId, outputIo = 0, inputId, inputIo = 0) {
        const outputObject = typeof outputId === 'object' ? outputId : this.getObject(outputId);
        if (!outputObject) {
            throw new Error('Soundstage.createPipe() output object #' + outputId + ' not found');
        }

        // Resolve output stream: 'default' aliases [0], otherwise direct property lookup ([0], [1], .monitor, ...)
        const output = outputIo === 'default' ?
            outputObject[0] :
            outputObject[outputIo] ;
        if (!output || typeof output.pipe !== 'function') {
            throw new Error('Soundstage.createPipe() output object #' + localId(this, outputObject) + ' has no output ' + outputIo);
        }

        const inputObject = typeof inputId === 'object' ? inputId : this.getObject(inputId);
        if (!inputObject) {
            throw new Error('Soundstage.createPipe() input object #' + inputId + ' not found');
        }

        // Default target (0 / 'default') pipes directly into inputObject; named targets resolve a property
        const input = inputIo === 0 || inputIo === 'default' ?
            inputObject :
            inputObject[inputIo] ;
        if (!input) {
            throw new Error('Soundstage.createPipe() input object #' + localId(this, inputObject) + ' has no input ' + inputIo);
        }

        log('Pipe', localId(this, outputObject) + '[' + outputIo + '] to #' + localId(this, inputObject) + (input === inputObject ? '' : '.' + inputIo));
        output.pipe(input);
        return this;
    }

    /**
    .createConnection(outputObject, outputIndex = 0, inputObject, inputIndex = 0)
    Connects an audio output channel of `outputObject` (object or id; `0` is
    stage audio input) to an audio input channel of `inputObject` (object or id;
    `0` is stage master output). Returns `this`.
    **/
    createConnection(outputId, outputIndex = 0, inputId, inputIndex = 0) {
        const outputObject = typeof outputId === 'object' ? outputId : this.getObject(outputId);
        if (!outputObject) {
            throw new Error('Soundstage.createConnection() output object #' + outputId + ' not found');
        }

        const inputObject = typeof inputId === 'object' ? inputId : this.getObject(inputId);
        if (!inputObject) {
            throw new Error('Soundstage.createConnection() input object #' + inputId + ' not found');
        }

        // Stage -> child (or stage -> stage): route from stage #input bus
        if (outputObject === this) {
            const targetId   = localId(this, inputObject);
            const sourceNode = this.get('input');
            const targetNode = inputObject === this ? this.#output : inputObject.get && inputObject.get('input');
            if (!sourceNode) throw new Error('Soundstage.createConnection() stage has no audio input');
            if (!targetNode) throw new Error('Soundstage.createConnection() input object #' + targetId + ' has no audio inputs');

            log('Connect', '0-' + outputIndex + ' to ' + targetId + '-' + inputIndex);
            sourceNode.connect(targetNode, outputIndex, inputIndex);
            this.#connections.push(0, outputIndex, targetId, inputIndex);
            return this;
        }

        // Child -> stage (0): route into stage master #output bus with id 0
        const target = inputObject === this ? this.#outputTarget : inputObject;

        log('Connect', outputObject.id + '-' + outputIndex + ' to ' + target.id + '-' + inputIndex);
        outputObject.connect(target, outputIndex, inputIndex);
        return this;
    }

    saveAudioBuffers(fn) {
        return Promise.all(this.objects.map((object) => {
            return object.saveAudioBuffers ?
                object
                .saveAudioBuffers(fn)
                .catch((error) => {
                    console.error(`Failed to save audio buffers in object ${ object.id }`);
                    throw error;
                }) :
                null ;
        }));
    }

    destroy() {
        // Tear down root sequencer, distributor, transport clock, buses, and child objects
        super.destroy();
        this.#distributor.stop();
        if (this.transport.status !== 'idle' && this.transport.stopTime === undefined) {
            this.transport.stop();
        }
        if (this.#output) this.#output.disconnect();
        if (this.#input)  this.#input.disconnect();
        this.#connections.length = 0;
        this.objects.forEach(destroy);
        return this;
    }

    toJSON() {
        return assign({
            version,
            pipes:       getPipesFromObjects(this, this.objects),
            connections: getConnectionsFromObjects(this.#connections, this.objects)
        }, super.toJSON());
    }

    /**
    Soundstage.from(data = {}, context)
    Synchronously constructs a `Soundstage` from a serialised stage data object.
    **/
    static from(data = {}, context = createContext()) {
        return new Soundstage(context, data);
    }

    /**
    Soundstage.load(data = {}, context)
    Preloads any async AudioWorklet/WASM node modules registered in `modules/nodes.js`,
    builds the `Soundstage`, and waits for any object-level `.ready` promises
    (e.g. sample maps, IR buffers, WASM modules) before resolving.
    **/
    static async load(data = {}, context = createContext()) {
        const nodes     = await import('./nodes.js');
        const preloaded = await nodes.preload(context);
        if (preloaded.length) log('Soundstage', 'preloaded', preloaded.map(get('name')).join(', '));
        const stage     = Soundstage.from(data, context);

        // Wait for any object-level async resources (supports Promise or ready() method)
        await Promise.all(stage.objects.map((object) =>
            typeof object.ready === 'function' ? object.ready() : object.ready
        ));

        return stage;
    }

    static types = types;

    static register() {
        let constructor, type;
        let n = -1;
        while (constructor = arguments[++n]) {
            type = toDashCase(constructor.name);
            types[type] = constructor;
        }
    }
}

define(Soundstage.prototype, {
    connections: { value: nothing, writable: false },
    pipes:       { value: nothing, writable: false },
    parameters:  { value: nothing, writable: false }
});
