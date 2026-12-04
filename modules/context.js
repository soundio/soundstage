
import cache   from 'fn/cache.js';
import config  from './config.js';
import { log } from './log.js';


// Crude polyfill for systems without getOutputTimeStamp()
if (globalThis.AudioContext && !AudioContext.prototype.getOutputTimestamp) {
    log('Polyfill', 'AudioContext.getOutputTimestamp()');

    AudioContext.prototype.getOutputTimestamp = function() {
        return {
            contextTime:     this.currentTime - (this.outputLatency || 0),
            performanceTime: performance.now()
        };
    };
}
else /*if (isSafari)*/ {
    // TODO: Safari appears to get contextTime VERY wrong on the native
    // getOutputTimestamp()... can we sanitise it?
}


// Safari does not provide context.outputLatency
if (globalThis.AudioContext && !('outputLatency' in AudioContext.prototype)) {
    log('Polyfill', 'AudioContext.outputLatency');

    // Just a quick guess for now. You'll never get this short a latency on
    // Windows, more like 0.02 - no ASIO drivers, see.
    Object.defineProperty(AudioContext.prototype, 'outputLatency', {
        get: function() {
            return 128 / this.sampleRate;
        }
    });
}


/** createContext() **/

// Event types that allow a context to resume
const types = ['pointerdown', 'mousedown', 'keydown', 'touchstart', 'contextmenu'];

function add(fn, type) {
    document.addEventListener(type, fn);
    return fn;
}

function remove(fn, type) {
    document.removeEventListener(type, fn);
    return fn;
}

export const createContext = cache(() => {
    const context = new AudioContext();

    if (context.state === 'suspended') {
        log('AudioContext', 'suspended', 'user interaction required');
        let resumed = false;

        function handle(e) {
            context
            .resume()
            .then(() => {
                if (resumed) { return; }
                log('AudioContext', 'resumed', '"' + e.type + '"');
                resumed = true;
                types.reduce(remove, handle);
            });
        }

        // Listen for user events, resume the context when one is detected
        types.reduce(add, handle);
    }

    return context;
});


/** isAudioContext() **/

export function isAudioContext(object) {
    return !!(globalThis.AudioContext && AudioContext.prototype.isPrototypeOf(object));
}


/**
timeAtDomTime(context, domTime)
Converts a DOMHighResTimeStamp (`performance.now()` or `event.timeStamp`) to
AudioContext output time, applying `config.latencyCompensationOffset`.
**/

export function timeAtDomTime(context, domTime) {
    const stamp = context.getOutputTimestamp();

    // Before the first audio render callback, performanceTime is 0
    if (!stamp.performanceTime) {
        return context.currentTime - (context.outputLatency || 0) + config.latencyCompensationOffset;
    }

    return stamp.contextTime + (domTime - stamp.performanceTime) / 1000 + config.latencyCompensationOffset;
}

/**
domTimeAtTime(context, time)
Converts an AudioContext output `time` to a DOMHighResTimeStamp
(`performance.now()` domain), accounting for `config.latencyCompensationOffset`.
**/

export function domTimeAtTime(context, time) {
    const stamp = context.getOutputTimestamp();

    // Before the first audio render callback, performanceTime is 0
    if (!stamp.performanceTime) {
        return performance.now() + (time - (context.currentTime - (context.outputLatency || 0) + config.latencyCompensationOffset)) * 1000;
    }

    return stamp.performanceTime + (time - config.latencyCompensationOffset - stamp.contextTime) * 1000;
}

export function getPerformanceLatency(context) {
    console.log('Quantum', 128 / context.sampleRate, 'baseLatency', context.baseLatency, 'outputLatency', context.outputLatency);

        // The time from the earliest we may schedule something to it getting
        // passed to destination, one quantum's duration
    return 128 / context.sampleRate
        // The time it takes for destination to pass out to the audio output device
        + context.baseLatency
        // The time the audio output device takes to process and play it
        + context.outputLatency;
}


// Per-context constant dejitter state: { delay, reported, underruns }
const dejitterStates = new WeakMap();

// Maximum hardware stamp age (ms) considered fresh for pipeline-lead calibration
const MAX_STAMP_AGE_MS = 100;
// Floor for sanity ceiling (s) so a stall or suspend cannot latch an absurd delay
const MIN_MAX_DELAY    = 0.15;
// Sustained underrun count before nudging the constant delay upward
const UNDERRUN_LIMIT   = 3;

// Round a positive duration upward to an integer number of render quantums
function ceilQuantum(seconds, quantum) {
    return seconds <= 0 ? 0 : Math.ceil((seconds / quantum) - 1e-9) * quantum ;
}

// Create initial dejitter state from reported Web Audio latencies plus headroom
function createDejitterState(reported, quantum, headroom) {
    return {
        reported,
        delay:     ceilQuantum(reported + headroom, quantum),
        underruns: 0
    };
}

/**
contextTimeAtTime(context, time = timeAtDomTime(context, performance.now()))
Maps an audio output `time` (such as from `timeAtDomTime(context, e.timeStamp)`)
to a Web Audio schedule `contextTime` ahead of `context.currentTime` by adding a
constant per-context dejitter delay. Preserves exact sub-quantum inter-event
timing rather than clamping live events onto render-quantum boundaries.
**/

export function contextTimeAtTime(context, time = timeAtDomTime(context, performance.now())) {
    const sampleRate = context.sampleRate || 48000;
    const quantum    = 128 / sampleRate;
    // 1 quantum headroom for render-quantum stepping and normal MIDI/JS delivery age
    const headroom   = 1 * quantum;
    const reported   = (context.baseLatency || 0) + (context.outputLatency || 0);
    const maxDelay   = Math.max(MIN_MAX_DELAY, reported + 0.05);

    let state = dejitterStates.get(context);
    if (!state) {
        state = createDejitterState(reported, quantum, headroom);
        dejitterStates.set(context, state);
    }
    // Reset baseline if the audio output device changes (e.g. Bluetooth connected/disconnected)
    else if (Math.abs(reported - state.reported) > quantum) {
        state.reported  = reported;
        state.delay     = ceilQuantum(reported + headroom, quantum);
        state.underruns = 0;
    }

    // Refine delay from true instantaneous pipeline lead L = currentTime - speakerTime(now)
    // whenever getOutputTimestamp() is fresh (discovers true latency on Safari, etc.)
    const stamp = typeof context.getOutputTimestamp === 'function' ?
        context.getOutputTimestamp() :
        null ;

    if (stamp && stamp.performanceTime > 0) {
        const stampAge = performance.now() - stamp.performanceTime;
        // Skip stale stamps (suspended context / stall) or unaligned mock clocks
        if (stampAge >= -5 && stampAge < MAX_STAMP_AGE_MS) {
            const speakerNow = stamp.contextTime + stampAge / 1000;
            const lead       = context.currentTime - speakerNow;

            // Only step delay up when remaining margin falls below 1 quantum (hysteresis
            // avoids clock-jitter micro-creep), ignoring non-physical glitch readings
            if (lead >= 0 && lead < maxDelay && lead + quantum > state.delay) {
                const target = ceilQuantum(lead + headroom, quantum);
                state.delay  = target < maxDelay ? target : maxDelay ;
            }
        }
    }

    // Apply constant delay so consecutive events land at their true sub-quantum offsets
    const contextTime = time + state.delay;
    const now         = context.currentTime;

    if (contextTime < now) {
        // Count underruns; a one-off GC/delivery stall clamps just this event without latching
        state.underruns += 1;
        if (state.underruns >= UNDERRUN_LIMIT) {
            // Sustained underrun (e.g. slow USB-MIDI delivery): nudge delay gently by up to headroom
            const deficit   = now - contextTime;
            const step      = Math.min(ceilQuantum(deficit + quantum, quantum), headroom);
            const next      = state.delay + step;
            state.delay     = next < maxDelay ? next : maxDelay ;
            state.underruns = 0;
        }
        // Clamp overdue event to currentTime so live attack transients are not chopped
        return now;
    }

    // Decay leaky underrun counter on on-time events
    if (state.underruns > 0) {
        state.underruns = state.underruns > 0.5 ? state.underruns - 0.5 : 0 ;
    }

    return contextTime;
}
