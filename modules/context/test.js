
import {
    assertAlmostEquals as approx,
    assertGreaterOrEqual as gte
} from 'jsr:@std/assert@1';

import config from '../config.js';
import { timeAtDomTime, domTimeAtTime, contextTimeAtTime } from '../context.js';


const SAMPLE_RATE = 48000;
const QUANTUM     = 128 / SAMPLE_RATE; // 2.6667ms


Deno.test('contextTimeAtTime() preserves exact sub-quantum inter-event timing across block jumps and delivery jitter', () => {
    // 256-sample hardware block (5.333ms) + 512-sample DAC latency (10.667ms)
    const blockDuration = 256 / SAMPLE_RATE;
    const baseLatency   = blockDuration;
    const outputLatency = 512 / SAMPLE_RATE;
    const basePerf      = performance.now();

    let stamp = { contextTime: 1.000, performanceTime: basePerf };
    const ctx = {
        sampleRate:  SAMPLE_RATE,
        baseLatency,
        outputLatency,
        currentTime: 1.000 + baseLatency + outputLatency,
        getOutputTimestamp: () => stamp
    };

    // Four notes with non-quantum intervals and varying main-thread delivery lags (< 1 quantum)
    const noteOffsetsMs = [0.0, 37.13, 81.47, 129.83];
    const deliveryLagMs = [0.5, 2.2, 0.2, 1.9];
    const scheduled     = [];

    for (let i = 0; i < noteOffsetsMs.length; i++) {
        // Snap hardware output stamp to discrete 256-sample block boundary
        const eventMs    = noteOffsetsMs[i];
        const arrivalSec = (eventMs + deliveryLagMs[i]) / 1000;
        const blockIndex = Math.floor(arrivalSec / blockDuration);
        const blockSec   = blockIndex * blockDuration;

        stamp = {
            contextTime:     1.000 + blockSec,
            performanceTime: basePerf + blockSec * 1000
        };
        // Render thread jumps ahead in discrete hardware block bursts
        ctx.currentTime = 1.000 + blockSec + baseLatency + outputLatency;

        const outTime     = timeAtDomTime(ctx, basePerf + eventMs);
        const contextTime = contextTimeAtTime(ctx, outTime);

        // Every note must land strictly ahead of currentTime (no render-quantum clamping)
        gte(contextTime, ctx.currentTime);
        scheduled.push(contextTime);
    }

    // Inter-note intervals must match played DOM deltas with zero jitter
    approx(scheduled[1] - scheduled[0], (37.13 - 0.0) / 1000,   1e-9);
    approx(scheduled[2] - scheduled[1], (81.47 - 37.13) / 1000, 1e-9);
    approx(scheduled[3] - scheduled[2], (129.83 - 81.47) / 1000, 1e-9);
});

Deno.test('contextTimeAtTime() discovers true pipeline lead when outputLatency is underreported and holds steady with hysteresis', () => {
    // Simulate Safari: outputLatency polyfilled to 1 quantum while real pipeline lead peaks at 20ms
    let lead = 0.020;
    const ctx = {
        sampleRate:    SAMPLE_RATE,
        baseLatency:   256 / SAMPLE_RATE,
        outputLatency: QUANTUM,
        currentTime:   10.020,
        getOutputTimestamp: () => {
            const now = performance.now();
            // Fresh stamp 2ms old with instantaneous pipeline lead `lead`
            return {
                contextTime:     ctx.currentTime - lead - 0.002,
                performanceTime: now - 2
            };
        }
    };

    // First call discovers 20ms lead -> delay becomes ceilQuantum(0.020 + 1*Q) = 9 * QUANTUM (24.0ms)
    const t0 = contextTimeAtTime(ctx, 10.000);
    const expectedDelay = 9 * QUANTUM;
    approx(t0, 10.000 + expectedDelay, 1e-9);

    // Subsequent calls with lead oscillating [12ms..20.5ms] stay within 1-quantum hysteresis band
    lead = 0.012;
    const t1 = contextTimeAtTime(ctx, 10.050);
    approx(t1 - t0, 0.050, 1e-9);

    lead = 0.0205;
    const t2 = contextTimeAtTime(ctx, 10.123);
    approx(t2 - t1, 0.073, 1e-9);
});

Deno.test('contextTimeAtTime() clamps a single GC stall without latching high latency onto subsequent notes', () => {
    const baseLatency   = 256 / SAMPLE_RATE;
    const outputLatency = 512 / SAMPLE_RATE;
    const expectedDelay = 7 * QUANTUM; // reported (6Q) + headroom (1Q)

    const ctx = {
        sampleRate:  SAMPLE_RATE,
        baseLatency,
        outputLatency,
        currentTime: 2.016,
        getOutputTimestamp: () => {
            const now = performance.now();
            return {
                contextTime:     ctx.currentTime - 0.016 - 0.001,
                performanceTime: now - 1
            };
        }
    };

    // Note 1: normal on-time arrival
    const t1 = contextTimeAtTime(ctx, 2.000);
    approx(t1, 2.000 + expectedDelay, 1e-9);

    // Note 2: main-thread GC stall makes output time 200ms late -> clamps just this note to currentTime
    const tStalled = contextTimeAtTime(ctx, 1.800);
    approx(tStalled, ctx.currentTime, 1e-9);

    // Note 3: normal arrival resumes with exact original constant delay (no 200ms latch)
    ctx.currentTime = 2.066;
    const t3 = contextTimeAtTime(ctx, 2.050);
    approx(t3, 2.050 + expectedDelay, 1e-9);
    approx(t3 - t1, 0.050, 1e-9);
});

Deno.test('contextTimeAtTime() nudges gently on sustained underruns and resets on audio device change', () => {
    const baseLatency   = 256 / SAMPLE_RATE;
    const outputLatency = 512 / SAMPLE_RATE;
    const initialDelay  = 7 * QUANTUM; // 18.667ms

    const ctx = {
        sampleRate:  SAMPLE_RATE,
        baseLatency,
        outputLatency,
        currentTime: 5.020,
        getOutputTimestamp: () => ({ contextTime: 5.000, performanceTime: 0 })
    };

    // Three consecutive underruns (deficit ~1.33ms each, e.g. slow USB-MIDI hub)
    approx(contextTimeAtTime(ctx, 5.000), ctx.currentTime, 1e-9);
    approx(contextTimeAtTime(ctx, 5.000), ctx.currentTime, 1e-9);
    // Third underrun clamps this note and nudges delay up by headroom (to 8 * QUANTUM = 21.333ms)
    approx(contextTimeAtTime(ctx, 5.000), ctx.currentTime, 1e-9);

    // Fourth event with the same 20ms deficit now clears currentTime without clamping
    const t4 = contextTimeAtTime(ctx, 5.000);
    approx(t4, 5.000 + 8 * QUANTUM, 1e-9);
    gte(t4, ctx.currentTime);

    // Simulate switching to Bluetooth headphones (outputLatency jumps to 150ms)
    ctx.outputLatency = 0.150;
    ctx.currentTime   = 6.155;
    const tBt = contextTimeAtTime(ctx, 6.000);
    gte(tBt, ctx.currentTime);

    // Simulate unplugging Bluetooth -> baseline resets back to wired speaker latency
    ctx.outputLatency = outputLatency;
    ctx.currentTime   = 7.016;
    const tWired = contextTimeAtTime(ctx, 7.000);
    approx(tWired, 7.000 + initialDelay, 1e-9);
});

Deno.test('contextTimeAtTime() supports omitted time and composes with timeAtDomTime/domTimeAtTime', () => {
    const basePerf = performance.now();
    const stamp    = { contextTime: 3.000, performanceTime: basePerf };
    const ctx = {
        sampleRate:    SAMPLE_RATE,
        baseLatency:   256 / SAMPLE_RATE,
        outputLatency: 512 / SAMPLE_RATE,
        currentTime:   3.016,
        getOutputTimestamp: () => stamp
    };

    // Omitting time defaults to current output time and schedules ahead of currentTime
    const tDefault = contextTimeAtTime(ctx);
    gte(tDefault, ctx.currentTime);

    // Round-trip DOM <-> output time and forward to dejittered AudioContext schedule time
    const out = timeAtDomTime(ctx, basePerf + 1.5);
    approx(domTimeAtTime(ctx, out), basePerf + 1.5, 1e-6);
    gte(contextTimeAtTime(ctx, out), ctx.currentTime);

    // Ensure config.latencyCompensationOffset stays clean
    approx(config.latencyCompensationOffset, 0, 1e-9);
});
