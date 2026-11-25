
/**
Sample(context, sources)

```
const sample = stage.createNode('sample', [{
    src: 'path/to/data.json'
}]);
```

The 'sample' node represents a set of audio buffers whose playback is mapped
to note range and velocity. Mapping is defined in a JSON file `src`.

```
sample.start();
```
**/

/**
.src
Path to a JSON file for sample set data. See [Todo:link] Sample Set Data.
**/

/**
.gain
A float read on `.start()`
**/

/**
.frequency
A float read on `.start()`.
**/

/**
.detune
An AudioParam that modifies the frequency in cents.
**/


import Data from 'fn/data.js';
import { floatToFrequency } from 'midi/note.js';
import normalise      from 'fn/normalise.js';
import Playable       from '../modules/playable.js';
import parseFrequency from '../modules/parse/parse-frequency.js';
import parseNoteRange from '../modules/parse/parse-note-range.js';
import parseGainRange from '../modules/parse/parse-gain-range.js';
import requestBuffer  from '../modules/request-buffer.js';
import requestData    from '../modules/request-data.js';
import { attackAtTime, releaseAtTime60 } from '../modules/param.js';
import { log }        from '../modules/log.js';


const DEBUG        = globalThis.DEBUG;
const assign       = Object.assign;
const define       = Object.defineProperties;

// Duration in seconds of the anti-click -60dB exponential fade scheduled when
// choking an active voice before it is stolen and reused.
const FADEDURATION = 0.004;

// Zero-gain guard band in seconds left between the end of a choke fade and the
// replacement note's onset, so the old AudioBufferSourceNode stops inside
// guaranteed silence (~12 samples either side at 48kHz) rather than racing
// against the new note's gain setValueAtTime(). Keep FADEDURATION + CHOKESILENCE
// <= Polyphonic's STEALGUARD so every stolen voice has room to fade cleanly.
const CHOKESILENCE = 0.0005;

// Per-context caches: resolvedSrc -> { name, regions }, and url -> AudioBuffer
const mapCache    = new WeakMap();
const bufferCache = new WeakMap();

function getMapCache(context) {
    let map = mapCache.get(context);
    if (!map) {
        map = new Map();
        mapCache.set(context, map);
    }
    return map;
}

function getBufferCache(context) {
    let map = bufferCache.get(context);
    if (!map) {
        map = new Map();
        bufferCache.set(context, map);
    }
    return map;
}

function resolveUrl(src, base = globalThis.location && globalThis.location.href) {
    // Support both absolute URLs and paths relative to the current document
    return base ? new URL(src, base).href : new URL(src).href;
}

function regionUrl(region) {
    // Prefer compressed low-bandwidth asset (srclow/urlloq) by default, falling back to original (src/url)
    return region.srclow || region.urlloq || region.src || region.url;
}

function loadRegionBuffer(context, buffers, region) {
    const primary  = regionUrl(region);
    const fallback = region.src || region.url;

    // Fetch preferred URL; fall back to high-quality original if compressed asset fails
    return requestBuffer(context, primary)
    .catch((err) => {
        if (fallback && fallback !== primary) return requestBuffer(context, fallback);
        throw err;
    })
    .then((buffer) => buffers.set(primary, buffer))
    .catch((e) => {
        throw new Error('Region src "' + primary + '" ' + e.message);
    });
}

function parseRegions(regions, baseUrl) {
    return Data.objectOf(regions).map((region) => {
        const rawSrc = region.src || region.url;
        const rawLow = region.srclow || region.urlloq;

        // Clone region so cached requestData JSON is never mutated in place
        const parsed = assign({
            gain:    1,
            attack:  0,
            release: 0,
            mute:    0
        }, region, {
            frequency: region.frequency !== undefined ? parseFrequency(region.frequency) : undefined,
            noterange: region.noterange !== undefined ? parseNoteRange(region.noterange) : undefined,
            gainrange: region.gainrange !== undefined ? parseGainRange(region.gainrange) : undefined
        });

        // Resolve relative region URLs against baseUrl when provided
        if (rawSrc) parsed.src    = baseUrl ? new URL(rawSrc, baseUrl).href : rawSrc;
        if (rawLow) parsed.srclow = baseUrl ? new URL(rawLow, baseUrl).href : rawLow;
        return parsed;
    });
}

const defaults = {
    //src: 'https://sos-ch-gva-2.exo.io/soundio-samples/Udu/samples.json',
    //src: 'https://sos-ch-gva-2.exo.io/soundio-samples/Gretsch-Kit/samples.json',
    //src: 'https://sos-ch-gva-2.exo.io/soundio-samples/VCSL/piano-steinway-b.json',
    //src: 'https://sos-ch-gva-2.exo.io/soundio-samples/VCSL/piano-upright-knight.json'
    //src: 'https://sos-ch-gva-2.exo.io/soundio-samples/VCSL/wine-glasses.json'
    //src: 'https://sos-ch-gva-2.exo.io/soundio-samples/VCSL/pipe-organ-quiet-pedal.json'
    //src: 'https://sos-ch-gva-2.exo.io/soundio-samples/VCSL/marimba.json'
    //src: 'https://sos-ch-gva-2.exo.io/soundio-samples/VCSL/piano-kawai-grand.json'
    //src: 'https://sos-ch-gva-2.exo.io/soundio-samples/VCSL/kalimba-kenya.json',
    //src: 'https://sos-ch-gva-2.exo.io/soundio-samples/VCSL/organ-renaissance-4foot.json'
    //src: 'https://sos-ch-gva-2.exo.io/soundio-samples/VCSL/organ-renaissance-8foot.json'
    //src: 'https://sos-ch-gva-2.exo.io/soundio-samples/VCSL/organ-renaissance-full.json'
};

const properties = {
    promise: { enumerable: false, writable: true }
};

function rangeGain(range, value) {
    // Set gain based on range - linear interpolate (assume waveforms are
    // coherent) the crossfade at the 'ends' of the range
    return !range ? 1 :
        // Range does not have crossfades, gain is 1
        range.length < 3 ? 1 :
        // Note is in crossfade in range
        value < range[1] ? normalise(range[0], range[1], value) :
        // Note is in crossfade out range
        value > range[range.length - 2] ? normalise(range[range.length - 1], range[range.length - 2], value) :
        // Note is in full gain range
        1 ;
}

function createGainNode(context, outputNode, gainNode, region, time, note, gain) {
    const noteGain = rangeGain(region.noterange, note);
    const gainGain = rangeGain(region.gainrange, gain);
    // Combine note velocity gain, region trim, and note/gain crossfade weights
    const level    = gain * region.gain * noteGain * gainGain;

    // Create gainNode, it does not yet exist
    if (!gainNode) {
        gainNode = context.createGain();
        gainNode.connect(outputNode);
    }

    // Schedule attack
    if (region.attack) {
        attackAtTime(gainNode.gain, level, region.attack, time);
    }
    else {
        gainNode.gain.setValueAtTime(level, time);
    }

    return gainNode;
}

function createBufferNode(context, detuneNode, region, buffer, time, frequency, offset = 0) {
    const playbackRate = region.frequency ? frequency / region.frequency : 1;
    const loop         = Boolean(region.loopStart || region.loopEnd);

    // Combine explicit mid-note chase offset with any past-scheduled time delta
    const elapsed = offset + (time < context.currentTime ? context.currentTime - time : 0);
    if (elapsed > 0) {
        const bufferOffset = elapsed * playbackRate;
        // Skip starting when chase offset has already passed a one-shot buffer's end
        if (!loop && bufferOffset >= buffer.duration) return null;
    }

    const bufferNode = new AudioBufferSourceNode(context, {
        buffer,
        loopStart:    region.loopStart || 0,
        loopEnd:      region.loopEnd || 0,
        loop,
        playbackRate
    });

    // Connect audio-rate detune bus only when sample map is detuneable
    if (detuneNode) detuneNode.connect(bufferNode.detune);

    // Schedule playback with playbackRate-adjusted offset when chasing mid-note
    if (elapsed > 0) {
        const startAt      = time < context.currentTime ? context.currentTime : time;
        const bufferOffset = (elapsed * playbackRate) % buffer.duration;
        bufferNode.start(startAt, bufferOffset);
    }
    else {
        bufferNode.start(time);
    }

    return bufferNode;
}

export default class Sample extends Playable {
    #detune;
    #output;
    #regions;
    #sources;
    #src;

    tuning = 440;

    constructor(context, data = {}) {
        super(context);

        const detuneable = data.detuneable !== false;

        // Passive mono detune bus (omitted when detuneable === false) and output gain
        const detune = this.#detune = detuneable ?
            new GainNode(context, { gain: 1, channelCount: 1 }) :
            null ;
        const output = this.#output = new GainNode(context, { gain: 1 });

        define(this, {
            promise: properties.promise,
            detune:  { value: detune, enumerable: false }
        });

        this.detuneable = detuneable;
        this.#sources   = { length: 0 };

        if (data.tuning !== undefined) this.tuning = data.tuning;

        // Load from src URL or inline regions array when provided
        if (data.src)          this.src     = data.src;
        else if (data.regions) this.regions = data.regions;
    }

    get numberOfInputs()  { return 0; }
    get numberOfOutputs() { return 1; }

    connect() {
        return this.#output.connect.apply(this.#output, arguments);
    }

    disconnect() {
        return this.#output.disconnect.apply(this.#output, arguments);
    }

    destroy() {
        if (this.#detune) this.#detune.disconnect();
        this.#output.disconnect();
        return this;
    }

    get regions() {
        return Data.of(this.#regions);
    }

    set regions(regions) {
        const context = this.context;
        const buffers = getBufferCache(context);

        this.#src     = undefined;
        this.#regions = parseRegions(regions);

        // Synchronous fast path when all region buffers are already cached via preloadData()
        const pending = this.#regions.filter((region) => !buffers.has(regionUrl(region)));
        if (!pending.length) {
            this.promise = null;
            return;
        }

        // Pre-fetch and decode any uncached buffers for inline regions
        this.promise = Promise.all(pending.map((region) =>
            loadRegionBuffer(context, buffers, region)
        ))
        .then(() => { this.promise = null; });
    }

    get src() {
        return this.#src;
    }

    set src(src) {
        this.#src     = src;
        this.#regions = undefined;
        if (!src) {
            this.promise = null;
            return;
        }

        const context = this.context;
        const url     = resolveUrl(src);
        const cached  = getMapCache(context).get(url);

        // Synchronous fast path when already preloaded via Soundstage.load() / preloadData()
        if (cached) {
            this.name     = cached.name;
            this.#regions = cached.regions;
            this.promise  = null;
            return;
        }

        // Async fallback when src is assigned without prior preload
        this.promise = Sample.preloadData(context, { src })
        .then((entry) => {
            // Ignore stale loads if src was changed while in flight
            if (this.#src !== src) return;
            this.name     = entry.name;
            this.#regions = entry.regions;
            this.promise  = null;
        });
    }

    start(time, note = 69, gain = 1, offset = 0) {
        if (gain === 0) return this;

        // Wait for src and buffers to load if not preloaded
        if (this.promise) {
            this.promise.then(() => {
                if (this.status === 'idle') this.start(time, note, gain, offset);
            });
            return this;
        }

        // Guard against starting before any regions are configured
        if (!this.#regions) return this;

        // Update .startTime
        super.start(time);
        time = this.startTime;

        const context    = this.context;
        const frequency  = floatToFrequency(note, this.tuning);
        const buffers    = getBufferCache(context);
        const sources    = this.#sources;
        const detuneNode = this.#detune;
        const outputNode = this.#output;

        // Drop any stale bufferNode.detune fan-out connections from previous pooled notes
        if (detuneNode) detuneNode.disconnect();
        sources.length = 0;

        let n = -1;
        let region, noteRange, gainRange, buffer, gainNode, bufferNode;

        while (region = this.#regions[++n]) {
            // If note is not within region note range, ignore it
            noteRange = region.noterange;
            if (noteRange && (note < noteRange[0] || note > noteRange[noteRange.length - 1])) continue;

            // If gain is not within region gain range, ignore it
            gainRange = region.gainrange;
            if (gainRange && (gain <= gainRange[0] || gain > gainRange[gainRange.length - 1])) continue;

            // If a buffer is not cached we can't play it
            buffer = buffers.get(regionUrl(region));
            if (!buffer) continue;

            // Create and start buffer source (returns null if chase offset passed buffer end)
            bufferNode = createBufferNode(context, detuneNode, region, buffer, time, frequency, offset);
            if (!bufferNode) continue;

            gainNode = createGainNode(context, outputNode, sources[sources.length], region, time, note, gain);
            bufferNode.connect(gainNode);

            gainNode.region     = region;
            gainNode.bufferNode = bufferNode;
            gainNode.stopTime   = undefined;

            sources[sources.length] = gainNode;
            ++sources.length;
        }

        if (DEBUG) log('Sampler', 'playing', sources.length + ' regions');

        return this;
    }

    stop(time = this.context.currentTime) {
        // Wait for src and buffers to load
        if (this.promise) {
            this.promise.then(() => {
                if (this.status !== 'idle') this.stop(time);
            });
            return this;
        }

        // Ignore stop if start() never scheduled playback (e.g. gain === 0 or no regions)
        if (this.startTime === undefined) return this;

        const sources = this.#sources;
        let n = sources.length;

        // Stopped before scheduled startTime: cancel cued sources silently with no release tail
        if (time <= this.startTime) {
            while (n--) {
                const gainNode = sources[n];
                gainNode.gain.cancelScheduledValues(0);
                gainNode.gain.setValueAtTime(0, 0);
                gainNode.bufferNode.stop(0);
            }
            if (this.#detune) this.#detune.disconnect();
            sources.length = 0;
            super.stop(this.startTime);
            return this;
        }

        // Release playing sources and track longest per-region release tail
        let endTime = time;
        let gainNode, region, stopTime;
        while (n--) {
            gainNode = sources[n];
            region   = gainNode.region;
            stopTime = releaseAtTime60(gainNode.gain, region.release, time);
            gainNode.bufferNode.stop(stopTime);
            gainNode.stopTime = stopTime;

            // Advance endTime to include release tail
            if (stopTime > endTime) endTime = stopTime;
        }

        // Update .stopTime and StatusSignal once with full release tail end
        super.stop(endTime);
        return this;
    }

    /**
    .choke(time)
    Silences active or cued sources before `time` (using a short exponential
    fade into a brief zero-gain guard band when room allows) so a voice can be
    stolen without overlapping sources or boundary spikes. Returns `this`.
    **/
    choke(time = this.context.currentTime) {
        if (this.startTime === undefined) return this;

        const now     = this.context.currentTime;
        const at      = time > now ? time : now;
        const fadeEnd = at - CHOKESILENCE;

        // Existing release already ends safely before choke guard band: leave stop intact
        if (this.stopTime !== undefined && this.stopTime <= fadeEnd) return this;

        const sources = this.#sources;
        let n         = sources.length;

        // Choked before scheduled startTime: cancel cued sources from startTime onward
        if (at <= this.startTime) {
            while (n--) {
                const gainNode = sources[n];
                gainNode.gain.cancelScheduledValues(this.startTime);
                gainNode.gain.setValueAtTime(0, this.startTime);
                gainNode.bufferNode.stop(0);
                gainNode.stopTime = this.startTime;
            }
            if (this.#detune) this.#detune.disconnect();
            sources.length = 0;
            super.stop(this.startTime);
            return this;
        }

        // Fade to 0 by `fadeEnd` and stop bufferNode inside the silent guard band before `at`
        const fadeStart = fadeEnd - FADEDURATION;
        const stopAt    = at - CHOKESILENCE * 0.5;
        const canFade   = fadeStart > now && fadeStart > this.startTime;

        while (n--) {
            const gainNode = sources[n];
            // Skip sources whose scheduled release already ends before the guard band
            if (gainNode.stopTime !== undefined && gainNode.stopTime <= fadeEnd) continue;

            if (canFade) {
                // Smooth -60dB decay from current value (held or releasing), then exact 0 before stop
                releaseAtTime60(gainNode.gain, FADEDURATION, fadeStart);
                gainNode.gain.setValueAtTime(0, fadeEnd);
                gainNode.bufferNode.stop(stopAt);
                gainNode.stopTime = stopAt;
            }
            else {
                const cutAt = fadeEnd > now ? fadeEnd : at;
                gainNode.gain.cancelScheduledValues(cutAt);
                gainNode.gain.setValueAtTime(0, cutAt);
                gainNode.bufferNode.stop(cutAt);
                gainNode.stopTime = cutAt;
            }
        }

        super.stop(canFade ? stopAt : at);
        return this;
    }

    async saveAudioBuffers(fn) {
        return this.#regions.map(async (region) => {
            if (!region.src)    region.src    = await save(region.buffer);
            if (!region.srclow) region.srclow = await save(region.buffer, 'm4a');
        });
    }

    /**
    Sample.preloadData(context, data)
    Pre-fetches and decodes sample map JSON and audio buffers for `data.src`
    (or `data.regions`) into per-context caches so pooled voices start synchronously.
    **/
    static preloadData(context, data) {
        if (!data) return Promise.resolve();

        // Preload URL-backed sample map JSON and all region buffers
        if (data.src) {
            const url     = resolveUrl(data.src);
            const maps    = getMapCache(context);
            const buffers = getBufferCache(context);

            if (maps.has(url)) return Promise.resolve(maps.get(url));

            return requestData(url)
            .then((json) => {
                const regions = parseRegions(json.regions, url);
                return Promise.all(regions.map((region) =>
                    loadRegionBuffer(context, buffers, region)
                ))
                .then(() => {
                    const entry = { name: json.name, regions };
                    maps.set(url, entry);
                    if (DEBUG) log('Samples', 'loaded', url);
                    return entry;
                });
            })
            .catch((e) => {
                throw new Error('Sample src "' + data.src + '" not found. ' + e.message);
            });
        }

        // Preload inline regions array buffers
        if (data.regions) {
            const buffers = getBufferCache(context);
            const regions = parseRegions(data.regions);
            return Promise.all(regions.map((region) =>
                loadRegionBuffer(context, buffers, region)
            ))
            .then(() => ({ name: data.name, regions }));
        }

        return Promise.resolve();
    }

    static reset(node, [context, data]) {
        Playable.reset(node);
        // Only reload if src explicitly changed across pooled reuse
        if (data && data.src && data.src !== node.src) node.src = data.src;
        return node;
    }

    static config = {
        src:        { display: 'text' },
        //detune: AudioBufferSourceNode.config.detune,
        tuning:     { min: 220, max: 880, law: 'log' },
        detuneable: { type: 'boolean', default: true }
    }
}

define(Sample.prototype, {
    src:     { enumerable: true },
    regions: { enumerable: true }
});
