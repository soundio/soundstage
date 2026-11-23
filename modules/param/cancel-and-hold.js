/**
polyfillCancelAndHold(proto)

Polyfills `AudioParam.prototype.cancelAndHoldAtTime()` for browsers that still
lack it (Firefox). Wraps the scheduling methods on `proto` to maintain a shadow
timeline per param in a `WeakMap`, then emulates W3C `cancelAndHoldAtTime()`
using `cancelScheduledValues()` plus the matching truncated ramp or `set`.
**/

import { CURVES } from 'sequence/modules/event/curves.js';
import { interpolate } from '../automation.js';


const timelines = new WeakMap();

// Fetch or lazily create a param's shadow automation list [time, curve, value, duration, ...]
function getTimeline(param) {
    let list = timelines.get(param);
    if (!list) {
        list = [];
        timelines.set(param, list);
    }
    return list;
}

// Insert a shadow automation entry in ascending time order (stable for equal timestamps)
function pushEvent(param, time, curve, value, duration) {
    const list = getTimeline(param);
    let n = list.length;

    // Walk backward from the end (O(1) for the common monotonic-time append)
    while (n > 0 && list[n - 4] > time) n -= 4;

    if (n === list.length) {
        list.push(time, curve, value, duration);
    }
    else {
        list.splice(n, 0, time, curve, value, duration);
    }
}

// Truncate shadow timeline, dropping all entries with timestamp >= cancelTime
function truncateTimeline(param, cancelTime) {
    const list = timelines.get(param);
    if (!list || !list.length) return;

    let n = list.length;
    while (n > 0 && list[n - 4] >= cancelTime) n -= 4;
    list.length = n;
}

// Evaluate a param's shadow value at `time`, given `list[index]` is the latest event <= `time`
function evalShadowValue(list, index, time, fallback) {
    const t0 = list[index];
    const c0 = list[index + 1];
    const v0 = list[index + 2];
    const d0 = list[index + 3];

    // Target decays exponentially from the preceding value at t0
    if (c0 === CURVES.target) {
        if (d0 <= 0) return v0;
        const vStart = index >= 4 ? evalShadowValue(list, index - 4, t0, fallback) : fallback;
        return time <= t0 ? vStart : interpolate[CURVES.target](vStart, v0, 0, t0, time, d0);
    }

    // Value curve samples linearly across its array over [t0, t0 + d0]
    if (c0 === CURVES.curve) {
        if (!v0 || !v0.length) return fallback;
        if (time <= t0 || d0 <= 0) return v0[0];
        if (time >= t0 + d0) return v0[v0.length - 1];
        const pos  = ((time - t0) / d0) * (v0.length - 1);
        const lo   = pos | 0;
        const frac = pos - lo;
        return v0[lo] + (v0[lo + 1] - v0[lo]) * frac;
    }

    // Set, linear, and exponential hold their endpoint value at t0
    return v0;
}

export function polyfillCancelAndHold(proto) {
    const origSet    = proto.setValueAtTime;
    const origLin    = proto.linearRampToValueAtTime;
    const origExp    = proto.exponentialRampToValueAtTime;
    const origTarget = proto.setTargetAtTime;
    const origCurve  = proto.setValueCurveAtTime;
    const origCancel = proto.cancelScheduledValues;

    // Wrap scheduling methods to mirror calls into each param's WeakMap timeline
    proto.setValueAtTime = function(value, startTime) {
        const res = origSet.call(this, value, startTime);
        pushEvent(this, startTime, CURVES.set, value, 0);
        return res;
    };

    proto.linearRampToValueAtTime = function(value, endTime) {
        const res = origLin.call(this, value, endTime);
        pushEvent(this, endTime, CURVES.linear, value, 0);
        return res;
    };

    proto.exponentialRampToValueAtTime = function(value, endTime) {
        const res = origExp.call(this, value, endTime);
        pushEvent(this, endTime, CURVES.exponential, value, 0);
        return res;
    };

    proto.setTargetAtTime = function(target, startTime, timeConstant) {
        const res = origTarget.call(this, target, startTime, timeConstant);
        pushEvent(this, startTime, CURVES.target, target, timeConstant);
        return res;
    };

    if (origCurve) {
        proto.setValueCurveAtTime = function(values, startTime, duration) {
            const res = origCurve.call(this, values, startTime, duration);
            // Copy curve samples so caller mutations cannot corrupt the shadow
            pushEvent(this, startTime, CURVES.curve, Float32Array.from(values), duration);
            return res;
        };
    }

    proto.cancelScheduledValues = function(cancelTime) {
        const res = origCancel.call(this, cancelTime);
        truncateTimeline(this, cancelTime);
        return res;
    };

    proto.cancelAndHoldAtTime = function(cancelTime) {
        const list = timelines.get(this);

        // No shadowed events: delegate directly to cancelScheduledValues
        if (!list || !list.length) {
            origCancel.call(this, cancelTime);
            return this;
        }

        // Find first event at or after cancelTime (p = n - 4 is latest event strictly before)
        let n = 0;
        while (n < list.length && list[n] < cancelTime) n += 4;
        const p = n - 4;

        // 1. Active linear or exponential ramp spanning or ending at cancelTime
        if (n < list.length && (list[n + 1] === CURVES.linear || list[n + 1] === CURVES.exponential)) {
            const nextTime  = list[n];
            const nextCurve = list[n + 1];
            const nextVal   = list[n + 2];
            const v0        = p >= 0 ? evalShadowValue(list, p, list[p], this.value) : this.value;
            const vHold     = p >= 0 ? interpolate[nextCurve](v0, nextVal, list[p], nextTime, cancelTime) : this.value;

            origCancel.call(this, cancelTime);

            // Preserve ramp curve shape up to cancelTime (guarding <= 0 for exponential)
            if (nextCurve === CURVES.exponential && vHold > 0) {
                origExp.call(this, vHold, cancelTime);
                list.length = n;
                list.push(cancelTime, CURVES.exponential, vHold, 0);
            }
            else {
                origLin.call(this, vHold, cancelTime);
                list.length = n;
                list.push(cancelTime, CURVES.linear, vHold, 0);
            }
            return this;
        }

        // 2. Explicit setValueAtTime right at cancelTime: preserve its value
        if (n < list.length && list[n] === cancelTime && list[n + 1] === CURVES.set) {
            let last = n;
            while (last + 4 < list.length && list[last + 4] === cancelTime && list[last + 5] === CURVES.set) {
                last += 4;
            }
            const vHold = list[last + 2];

            origCancel.call(this, cancelTime);
            origSet.call(this, vHold, cancelTime);
            list.length = n;
            list.push(cancelTime, CURVES.set, vHold, 0);
            return this;
        }

        // 3. In-flight setTargetAtTime or setValueCurveAtTime: anchor held value at cancelTime
        if (p >= 0 && (
            list[p + 1] === CURVES.target
            || (list[p + 1] === CURVES.curve && cancelTime < list[p] + list[p + 3])
        )) {
            const vHold = evalShadowValue(list, p, cancelTime, this.value);

            origCancel.call(this, cancelTime);
            origSet.call(this, vHold, cancelTime);
            list.length = n;
            list.push(cancelTime, CURVES.set, vHold, 0);
            return this;
        }

        // 4. Flat / post-event: simply cancel future events
        origCancel.call(this, cancelTime);
        list.length = n;
        return this;
    };
}

// Install automatically in browsers lacking native cancelAndHoldAtTime (e.g. Firefox)
if (globalThis.AudioParam && !AudioParam.prototype.cancelAndHoldAtTime) {
    polyfillCancelAndHold(AudioParam.prototype);
}
