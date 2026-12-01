import { log } from './log.js';

// Per-context maps: url -> Promise<AudioBuffer> (async) and url -> AudioBuffer (sync)
const promiseContexts = new WeakMap();
const bufferContexts  = new WeakMap();

function getPromiseCache(context) {
    let map = promiseContexts.get(context);
    if (!map) {
        map = new Map();
        promiseContexts.set(context, map);
    }
    return map;
}

function getBufferCache(context) {
    let map = bufferContexts.get(context);
    if (!map) {
        map = new Map();
        bufferContexts.set(context, map);
    }
    return map;
}

/**
getBuffer(context, url)
Returns the decoded `AudioBuffer` synchronously if `url` has already finished
loading for `context` via `requestBuffer()`, or `undefined` otherwise.
**/
export function getBuffer(context, url) {
    const cache = bufferContexts.get(context);
    return cache ? cache.get(url) : undefined;
}

/**
requestBuffer(context, url)
Fetches and decodes `url` for `context`, deduplicating in-flight requests and
populating the synchronous `getBuffer()` cache on success. Failed fetches are
evicted so transient errors can be retried.
**/
export default function requestBuffer(context, url) {
    const promises = getPromiseCache(context);
    if (promises.has(url)) return promises.get(url);

    if (globalThis.DEBUG) { log('Loading', 'buffer', url); }

    const buffers = getBufferCache(context);

    // Fetch binary audio and decode into context's sample rate
    const promise = fetch(url, {
        mode: 'cors',
        credentials: 'omit'
    })
    .then((response) => {
        if (!response.ok) throw new Error('HTTP ' + response.status + ' loading ' + url);
        return response.arrayBuffer();
    })
    .then((arrayBuffer) => context.decodeAudioData(arrayBuffer))
    .then((buffer) => {
        // Store decoded buffer for synchronous audio-thread lookups
        buffers.set(url, buffer);
        return buffer;
    })
    .catch((error) => {
        // Evict failed requests so transient failures or fallbacks don't stick forever
        promises.delete(url);
        throw error;
    });

    promises.set(url, promise);
    return promise;
}

