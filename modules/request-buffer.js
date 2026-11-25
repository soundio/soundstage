import { log } from './log.js';

// Per-context map of url -> Promise<AudioBuffer> so contexts never share decoded buffers
const contexts = new WeakMap();

function getContextCache(context) {
    let map = contexts.get(context);
    if (!map) {
        map = new Map();
        contexts.set(context, map);
    }
    return map;
}

export default function requestBuffer(context, url) {
    const cache = getContextCache(context);
    if (cache.has(url)) return cache.get(url);

    if (globalThis.DEBUG) { log('Loading', 'buffer', url); }

    // Fetch binary audio and decode into context's sample rate
    const promise = fetch(url, {
        mode: 'cors',
        credentials: 'omit'
    })
    .then((response) => {
        if (!response.ok) throw new Error('HTTP ' + response.status + ' loading ' + url);
        return response.arrayBuffer();
    })
    .then((arrayBuffer) => context.decodeAudioData(arrayBuffer));

    cache.set(url, promise);
    return promise;
}

