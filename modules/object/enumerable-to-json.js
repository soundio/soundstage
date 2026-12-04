
import { isAudioParamLike } from '../param.js';

/**
.toJSON()
JSON.stringify() normally picks up enumerable own properties. We want it to pick
up *all* enumerable properties (but not methods, obviously).
**/

const blacklist = {
    // Property names to ignore when listing enumerable params and properties
    // of an AudioNode
    context: true,
    numberOfInputs: true,
    numberOfOutputs: true,
    channelCount: true,
    channelCountMode: true,
    channelInterpretation: true,

    // Just for AnalyserNode, maybe devise a better place
    frequencyBinCount: true,

    // For AudioWorkletNode
    parameters: true,
    port: true
};

function toValue(value) {
    // Pass primitives and null through untouched
    if (!value || typeof value !== 'object') return value;
    // Honour custom toJSON() on nested StageObjects, Events, etc.
    if (value.toJSON) return value.toJSON();
    // Unwrap AudioParam to its current scalar value
    if (isAudioParamLike(value)) return value.value;
    // Convert typed arrays to plain arrays
    if (value instanceof Float32Array || value instanceof Float64Array) return Array.from(value);
    // Recursively map arrays and array-likes element-by-element
    if ('length' in value) return Array.from(value, toValue);
    // Fallback to plain object enumerable serialization
    return enumerableToJSON(value);
}

export default function enumerableToJSON(object) {
    const json = {};

    // Pick up all enumerable properties
    let name, value, type;
    for (name in object) {
        // Reject blacklisted names
        if (blacklist[name]) continue;
        // Reject names beginning with -
        if (name[0] === '-') continue;

        value = object[name];
        type = typeof value;

        // Reject methods and symbols
        if (type === 'function') continue;
        if (type === 'symbol') continue;
        if (globalThis.AudioBuffer && value instanceof AudioBuffer) continue;

        // Transfer value to json
        json[name] = toValue(value);
    }

    return json;
}
