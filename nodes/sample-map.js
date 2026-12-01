
/**
SampleMap(context, sources)

```
const sample = stage.createNode('samplemap', [{
    src: 'path/to/data.json'
}]);
```

The 'sample' node represents a set of audio buffers whose playback is mapped
to note range and velocity. Mapping is defined in a JSON file `src`.

```
samplemap.start();
```
**/

/**
.src
Path to a JSON file for sample set data. See [Todo:link] SampleMap Set Data.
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
import requestBuffer, { getBuffer } from '../modules/request-buffer.js';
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

// Per-context map cache for URL-backed src, per-object cache for inline data, and URL resolution cache
const mapCache     = new WeakMap();
const dataCache    = new WeakMap();
const resolvedUrls = Object.create(null);

function getMapCache(context) {
    let map = mapCache.get(context);
    if (!map) {
        map = new Map();
        mapCache.set(context, map);
    }
    return map;
}

function resolveUrl(src, base = globalThis.location && globalThis.location.href) {
    // Support both absolute URLs and paths relative to the current document
    return base ? new URL(src, base).href : new URL(src).href;
}

// Resolve a region's relative or absolute src against baseUrl with flat string-keyed caching
function resolveRegionUrl(src, baseUrl) {
    if (!src) return undefined;
    if (!baseUrl) return src;
    const key = baseUrl + '|' + src;
    return resolvedUrls[key] || (resolvedUrls[key] = new URL(src, baseUrl).href);
}

// Synchronous buffer lookup preferring srclow, falling back to src (via request-buffer.js sync cache)
function getRegionBuffer(context, region, baseUrl) {
    const primary = resolveRegionUrl(region.srclow || region.src, baseUrl);
    if (primary) {
        const buffer = getBuffer(context, primary);
        if (buffer) return buffer;
    }
    const fallback = region.srclow ? resolveRegionUrl(region.src, baseUrl) : undefined;
    return fallback ? getBuffer(context, fallback) : undefined;
}

// Fetch and decode a region's preferred audio asset, falling back to high-quality src on failure
function loadRegionBuffer(context, region, baseUrl) {
    const primary  = resolveRegionUrl(region.srclow || region.src, baseUrl);
    const fallback = resolveRegionUrl(region.src, baseUrl);
    if (!primary) return Promise.resolve();

    return requestBuffer(context, primary)
    .catch((err) => {
        if (fallback && fallback !== primary) return requestBuffer(context, fallback);
        throw err;
    })
    .catch((e) => {
        throw new Error('Region src "' + primary + '" ' + e.message);
    });
}

// Clone raw JSON regions into SampleMap-owned region objects without rewriting authored relative paths
function parseRegions(regions) {
    return Data.objectOf(regions).map((region) => {
        // Convert legacy region.url / region.urlloq into standard src / srclow on import
        const rawSrc = region.src    || region.url;
        const rawLow = region.srclow || region.urlloq;

        // Clone region so cached requestData JSON is never mutated in place
        const parsed = assign({
            gain:    1,
            offset:  0,
            attack:  0,
            release: 0,
            mute:    0
        }, region, {
            frequency: region.frequency !== undefined ? parseFrequency(region.frequency) : undefined,
            noterange: region.noterange !== undefined ? parseNoteRange(region.noterange) : undefined,
            gainrange: region.gainrange !== undefined ? parseGainRange(region.gainrange) : undefined
        });

        // Strip legacy aliases while preserving authored relative or absolute paths verbatim
        delete parsed.url;
        delete parsed.urlloq;
        if (rawSrc) parsed.src    = rawSrc;
        if (rawLow) parsed.srclow = rawLow;
        return parsed;
    });
}

// Parse and cache one shared { name, url, base, regions } entry per inline input data object
function getInlineEntry(data) {
    const raw = Data.objectOf(data);
    let entry = dataCache.get(raw);
    if (!entry) {
        const mapUrl = raw.url  ? resolveUrl(raw.url)          : undefined;
        const base   = raw.base ? resolveUrl(raw.base, mapUrl) : undefined;
        entry = {
            name:    raw.name,
            url:     mapUrl,
            base,
            regions: parseRegions(raw.regions)
        };
        dataCache.set(raw, entry);
    }
    return entry;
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

// Normalise `value` logarithmically over [min, max] so 0.5 lands at geometric midpoint sqrt(min * max)
function normaliseLog(min, max, value) {
    // Fall back to linear when a fade bound is zero/non-positive (e.g. fade-in from -∞ dB)
    if (min <= 0 || max <= 0 || value <= 0) return normalise(min, max, value);
    return Math.log(value / min) / Math.log(max / min);
}

// Compute crossfade weight in [0, 1] across a 1-, 2-, or 4-element range using `norm`
function rangeGain(range, value, norm = normalise) {
    // Assume phase-aligned coherent waveforms (complementary wings sum to 1)
    return !range ? 1 :
        // Range does not have crossfades, gain is 1
        range.length < 3 ? 1 :
        // Value is in crossfade-in wing [range[0]..range[1]]
        value < range[1] ? norm(range[0], range[1], value) :
        // Value is in crossfade-out wing [range[n-2]..range[n-1]]
        value > range[range.length - 2] ? norm(range[range.length - 1], range[range.length - 2], value) :
        // Value is in full gain range
        1 ;
}

function createGainNode(context, outputNode, gainNode, region, time, note, gain) {
    // MIDI notes are already log-frequency; linear gain ranges crossfade in log (dB) space
    const noteGain = rangeGain(region.noterange, note, normalise);
    const gainGain = rangeGain(region.gainrange, gain, normaliseLog);
    // Combine note velocity gain, region trim, and note/gain crossfade weights
    const level    = gain * (region.gain ?? 1) * noteGain * gainGain;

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

function createBufferNode(context, detuneNode, region, buffer, time, playbackRate, stagger = 0, chaseOffset = 0) {
    const loop        = Boolean(region.loopStart || region.loopEnd);
    const regionStart = region.startTime || 0;
    const now         = context.currentTime;

    // Effective start time of this staggered region (accounting for any mid-note chase offset)
    const floorTime   = time < now ? now : time;
    const scheduledAt = time + stagger - chaseOffset;

    let startAt, bufferOffset;
    if (scheduledAt >= floorTime) {
        // Region starts cleanly from regionStart at its staggered future timestamp
        startAt      = scheduledAt;
        bufferOffset = regionStart;
    }
    else {
        // Past-scheduled or mid-note chase: advance into buffer at playbackRate
        startAt      = floorTime;
        bufferOffset = regionStart + (floorTime - scheduledAt) * playbackRate;
    }

    // Skip starting when bufferOffset has already passed a one-shot buffer's end
    if (bufferOffset > 0 && !loop && bufferOffset >= buffer.duration) return null;

    const bufferNode = new AudioBufferSourceNode(context, {
        buffer,
        loopStart:    region.loopStart || 0,
        loopEnd:      region.loopEnd || 0,
        loop,
        playbackRate
    });

    // Connect audio-rate detune bus only when sample map is detuneable
    if (detuneNode) detuneNode.connect(bufferNode.detune);

    // Schedule playback from regionStart (or chased position) without chopping attack audio
    if (bufferOffset > 0) {
        bufferNode.start(startAt, loop ? bufferOffset % buffer.duration : bufferOffset);
    }
    else {
        bufferNode.start(startAt);
    }

    bufferNode._startAt = startAt;
    return bufferNode;
}

export default class SampleMap extends Playable {
    #detune = null;
    #entry;
    #output;
    #sources;
    #src;

    tuning = 440;

    constructor(context, data = {}) {
        super(context);

        this.#output  = new GainNode(context, { gain: 1 });
        this.#sources = { length: 0 };

        define(this, {
            promise: properties.promise
        });

        if (data.tuning !== undefined) this.tuning = data.tuning;

        // Load from remote JSON src, shared inline data object, or empty map
        if (data.src) {
            this.src = data.src;
        }
        else if (data.regions) {
            const entry   = this.#entry = getInlineEntry(data);
            const baseUrl = entry.base || entry.url;

            // Synchronous fast path when all region buffers are already cached via preloadData()
            const pending = entry.regions.filter((region) => !getRegionBuffer(context, region, baseUrl));
            if (!pending.length) {
                this.promise = null;
            }
            else {
                // Pre-fetch and decode any uncached buffers for inline regions
                this.promise = Promise.all(pending.map((region) =>
                    loadRegionBuffer(context, region, baseUrl)
                ))
                .then(() => { this.promise = null; });
            }
        }
        else {
            const mapUrl = data.url  ? resolveUrl(data.url)          : undefined;
            const base   = data.base ? resolveUrl(data.base, mapUrl) : undefined;
            this.#entry  = { name: data.name, url: mapUrl, base, regions: [] };
            this.promise = null;
        }
    }

    get numberOfInputs()  { return 0; }
    get numberOfOutputs() { return 1; }

    // Lazily allocate passive mono detune bus only when connected via voice graph
    get detune() {
        return this.#detune || (this.#detune = new GainNode(this.context, { gain: 1, channelCount: 1 }));
    }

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

    get name() {
        return this.#entry ? this.#entry.name : undefined;
    }

    set name(name) {
        if (this.#entry) this.#entry.name = name;
    }

    get base() {
        return this.#entry ? this.#entry.base : undefined;
    }

    set base(base) {
        if (!this.#entry) return;
        this.#entry.base = base ? resolveUrl(base, this.#entry.url) : undefined;
    }

    get url() {
        return this.#entry ? this.#entry.url : undefined;
    }

    set url(url) {
        if (!this.#entry) return;
        this.#entry.url = url ? resolveUrl(url) : undefined;
    }

    get regions() {
        return this.#entry ? Data.of(this.#entry.regions) : undefined;
    }

    get src() {
        return this.#src;
    }

    set src(src) {
        this.#src   = src;
        this.#entry = undefined;
        if (!src) {
            this.promise = null;
            return;
        }

        const context = this.context;
        const url     = resolveUrl(src);
        const cached  = getMapCache(context).get(url);

        // Synchronous fast path when already preloaded via Soundstage.load() / preloadData()
        if (cached) {
            this.#entry  = cached;
            this.promise = null;
            return;
        }

        // Async fallback when src is assigned without prior preload
        this.promise = SampleMap.preloadData(context, { src })
        .then((entry) => {
            // Ignore stale loads if src was changed while in flight
            if (this.#src !== src) return;
            this.#entry  = entry;
            this.promise = null;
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
        const entry = this.#entry;
        if (!entry || !entry.regions) return this;

        // Update .startTime
        super.start(time);
        time = this.startTime;

        const context    = this.context;
        const frequency  = floatToFrequency(note, this.tuning);
        const baseUrl    = entry.base || entry.url;
        const regions    = entry.regions;
        const sources    = this.#sources;
        const detuneNode = this.#detune;
        const outputNode = this.#output;

        // Drop any stale bufferNode.detune fan-out connections from previous pooled notes
        if (detuneNode) detuneNode.disconnect();
        sources.length = 0;

        let n = -1;
        let region, noteRange, gainRange, buffer, gainNode, bufferNode;

        // First pass: collect triggered regions and compute pitch-adjusted alignment leads
        const active = [];
        let maxLead  = -Infinity;

        while (region = regions[++n]) {
            // If note is not within region note range, ignore it
            noteRange = region.noterange;
            if (noteRange && (note < noteRange[0] || note > noteRange[noteRange.length - 1])) continue;

            // If gain is not within region gain range, ignore it
            gainRange = region.gainrange;
            if (gainRange && (gain <= gainRange[0] || gain > gainRange[gainRange.length - 1])) continue;

            // Resolve synchronous buffer from request-buffer cache (or direct region.buffer)
            buffer = getRegionBuffer(context, region, baseUrl) || region.buffer;
            if (!buffer) continue;

            // Convert native buffer alignment offset into wall-clock lead time at playbackRate
            const playbackRate = region.frequency ? frequency / region.frequency : 1;
            const lead         = (region.offset || 0) / playbackRate;
            if (lead > maxLead) maxLead = lead;

            active.push({ region, buffer, playbackRate, lead });
        }

        // Second pass: stagger start times so the highest-lead region plays first from startTime
        for (let i = 0; i < active.length; i++) {
            const item    = active[i];
            const stagger = maxLead - item.lead;

            bufferNode = createBufferNode(context, detuneNode, item.region, item.buffer, time, item.playbackRate, stagger, offset);
            if (!bufferNode) continue;

            // Schedule attack envelope at the staggered region's actual start time
            const startAt = bufferNode._startAt;
            gainNode = createGainNode(context, outputNode, sources[sources.length], item.region, startAt, note, gain);
            bufferNode.connect(gainNode);

            gainNode.region     = item.region;
            gainNode.bufferNode = bufferNode;
            gainNode.startTime  = startAt;
            gainNode.stopTime   = undefined;

            sources[sources.length] = gainNode;
            ++sources.length;
        }

        if (DEBUG) log('SampleMap', 'playing', sources.length + ' regions');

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
            // Cancel staggered regions that have not started yet silently
            if (time <= gainNode.startTime) {
                gainNode.gain.cancelScheduledValues(time);
                gainNode.gain.setValueAtTime(0, time);
                gainNode.bufferNode.stop(0);
                gainNode.stopTime = time;
                continue;
            }

            region   = gainNode.region;
            stopTime = releaseAtTime60(gainNode.gain, region.release || 0, time);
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
        let endTime     = this.startTime;

        while (n--) {
            const gainNode = sources[n];
            // Skip sources whose scheduled release already ends before the guard band
            if (gainNode.stopTime !== undefined && gainNode.stopTime <= fadeEnd) continue;

            // Cancel staggered sources that have not started yet silently
            if (at <= gainNode.startTime) {
                const cutAt = fadeEnd > now ? fadeEnd : at;
                gainNode.gain.cancelScheduledValues(cutAt);
                gainNode.gain.setValueAtTime(0, cutAt);
                gainNode.bufferNode.stop(0);
                gainNode.stopTime = cutAt;
                if (cutAt > endTime) endTime = cutAt;
                continue;
            }

            // Only apply the full choke fade when this source started before `fadeStart`
            const sourceCanFade = fadeStart > now && fadeStart > gainNode.startTime;
            if (sourceCanFade) {
                // Smooth -60dB decay from current value (held or releasing), then exact 0 before stop
                releaseAtTime60(gainNode.gain, FADEDURATION, fadeStart);
                gainNode.gain.setValueAtTime(0, fadeEnd);
                gainNode.bufferNode.stop(stopAt);
                gainNode.stopTime = stopAt;
                if (stopAt > endTime) endTime = stopAt;
            }
            else {
                const cutAt = fadeEnd > now ? fadeEnd : at;
                gainNode.gain.cancelScheduledValues(cutAt);
                gainNode.gain.setValueAtTime(0, cutAt);
                gainNode.bufferNode.stop(cutAt);
                gainNode.stopTime = cutAt;
                if (cutAt > endTime) endTime = cutAt;
            }
        }

        super.stop(endTime);
        return this;
    }

    async saveAudioBuffers() {
        const regions = this.#entry ? this.#entry.regions : [];
        return regions.map(async (region) => {
            if (!region.src)    region.src    = await save(region.buffer);
            if (!region.srclow) region.srclow = await save(region.buffer, 'm4a');
        });
    }

    /**
    SampleMap.preloadData(context, data)
    Pre-fetches and decodes sample map JSON and audio buffers for `data.src`
    (or inline `data.regions`) into shared caches so pooled voices start
    synchronously and share parsed region objects.
    **/
    static preloadData(context, data) {
        if (!data) return Promise.resolve();

        // Preload URL-backed sample map JSON and all region buffers
        if (data.src) {
            const url  = resolveUrl(data.src);
            const maps = getMapCache(context);

            if (maps.has(url)) return Promise.resolve(maps.get(url));

            return requestData(url)
            .then((json) => {
                // Canonical sample map url defaults to fetched JSON url; base overrides region resolution
                const mapUrl     = json.url  ? resolveUrl(json.url, url)    : url;
                const base       = json.base ? resolveUrl(json.base, mapUrl) : undefined;
                const regionBase = base || mapUrl;
                const regions    = parseRegions(json.regions);
                return Promise.all(regions.map((region) =>
                    loadRegionBuffer(context, region, regionBase)
                ))
                .then(() => {
                    const entry = { name: json.name, url: mapUrl, base, regions };
                    maps.set(url, entry);
                    if (DEBUG) log('SampleMap samples', 'loaded', url);
                    return entry;
                });
            })
            .catch((e) => {
                throw new Error('SampleMap src "' + data.src + '" not found. ' + e.message);
            });
        }

        // Preload inline regions array buffers using shared per-data parsed entry
        if (data.regions) {
            const entry      = getInlineEntry(data);
            const regionBase = entry.base || entry.url;
            return Promise.all(entry.regions.map((region) =>
                loadRegionBuffer(context, region, regionBase)
            ))
            .then(() => entry);
        }

        return Promise.resolve();
    }

    static reset(node, args) {
        Playable.reset(node);
        // Reload only if reset was invoked with a new data.src
        const data = args && args[1];
        if (data && data.src && data.src !== node.src) node.src = data.src;
        return node;
    }

    static config = {
        src:    { display: 'text' },
        //detune: AudioBufferSourceNode.config.detune,
        tuning: { min: 220, max: 880, law: 'log' }
    }
}

define(SampleMap.prototype, {
    name:    { enumerable: true },
    base:    { enumerable: true },
    url:     { enumerable: true },
    src:     { enumerable: true },
    regions: { enumerable: true }
});
