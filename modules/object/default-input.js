
import Stream           from 'fn/stream/stream.js';
import { NOTE_ADDRESS } from 'sequence/modules/event/address.js';
import { t60 }          from '../constants.js';
import { isAudioParamLike, schedulers } from '../param.js';

/**
DefaultInput(context, events, object)

Default leaf event input (`input(0)`) for a `StageObject`. Receives integer
slot indices `i` into a shared 24-byte `Events` buffer whose timestamps and
durations are already in AudioContext seconds, and dispatches them onto
`object.node || object`:

```
slot i (seconds) ---> DefaultInput ---> target.start(time, pitch, gain[, offset])
                          |               -> stored in #voices[id] (1..255)
                          +-----------> #voices[id].stop(time)   (id > 0)
                          |               or target.stop(time, pitch, gain) (id = 0)
                          +-----------> AudioParam scheduler / property set (control)
```

Extends hot `Stream` so stopping an upstream `Sequencer` leaves the object
input alive.
**/


function stopVoices(voices, stopTimes, time) {
    // Stop every active or future-cued voice slot and clear its reference
    for (let id = 1; id < 256; id++) {
        const voice = voices[id];
        if (voice) {
            // Skip voices whose previously scheduled stop has already passed
            if (stopTimes[id] > time) voice.stop(time);
            voices[id]    = undefined;
            stopTimes[id] = 0;
        }
    }
}


export default class DefaultInput extends Stream {
    #events;
    #voices    = new Array(256);
    #stopTimes = new Float64Array(256);

    constructor(context, events, object) {
        super();
        this.context = context || null;
        this.#events = events;
        this.object  = object.node || object;
    }

    /**
    .push(index)
    Reads slot `index` (in AudioContext seconds) from the `Events` buffer and
    dispatches it onto `this.object.node || this.object`.
    **/
    push(index) {
        const events = this.#events;
        const object = this.object;
        const event  = events.at(index);

        let time     = event.beat;

        switch (event.type) {
            case 'start': {
                // Skip targets that cannot start notes
                if (typeof object.start !== 'function') {
                    console.warn(`Object has no .start() - event ${ event } dropped`);
                    break;
                }

                const pitch = event.number;
                const gain  = event.gain;
                const id    = event.id;

                // Clamp past onset times to currentTime and pass elapsed offset
                let offset = 0;
                const context = this.context;
                if (context && time < context.currentTime) {
                    offset = context.currentTime - time;
                    time   = context.currentTime;
                }

                // Voice-stealing guard: stop any displaced voice still active at time
                if (id) {
                    const existing = this.#voices[id];
                    if (existing) {
                        if (this.#stopTimes[id] > time) existing.stop(time);
                        this.#voices[id]    = undefined;
                        this.#stopTimes[id] = 0;
                    }
                }

                // Start voice and track stoppable handle by note id
                const voice = offset ?
                    object.start(time, pitch, gain, offset) :
                    object.start(time, pitch, gain) ;

                if (id && voice && typeof voice.stop === 'function') {
                    this.#voices[id]    = voice;
                    this.#stopTimes[id] = Infinity;
                }
                break;
            }

            case 'stop': {
                // Read note id
                const id = event.id;
                if (id) {
                    const voice = this.#voices[id];
                    if (voice) {
                        const now = this.context ? this.context.currentTime : Infinity;
                        // Only reschedule when this stop is earlier than any cued stop
                        if (time < this.#stopTimes[id]) {
                            voice.stop(time);
                            this.#stopTimes[id] = time;
                        }
                        // Release handle once the effective stop is no longer in the future
                        if (this.#stopTimes[id] <= now) {
                            this.#voices[id]    = undefined;
                            this.#stopTimes[id] = 0;
                        }
                    }
                    break;
                }

                // id === 0: unaddressed (pitch-matched) stop, e.g. raw MIDI noteoff
                if (typeof object.stop !== 'function') {
                    console.warn(`Object has no .stop() - event ${ event } dropped`);
                    break;
                }

                object.stop(time, event.number, event.gain);
                break;
            }

            // chord — disabled until StageObjects implement .chord()
            /*
            case 'chord': {
                if (typeof object.chord === 'function') {
                    object.chord(time, event.number, event.hsid, event.duration);
                }
                break;
            }
            */

            case 'control': {
                // Reserved note-id control (0xFF00..0xFFFF) — per-note expression
                if (event.address >= NOTE_ADDRESS) break;

                // Ignore unknown object properties
                const name = event.param;
                if (!name || !(name in object)) {
                    console.warn(`Object has no property .${ name } - event ${ event } dropped`);
                    break;
                }

                const curve    = event.curve;
                const value    = event.value;
                const duration = event.duration;
                const param    = object[name];

                // Schedule AudioParam automation and invalidate its signal
                if (isAudioParamLike(param)) {
                    // Ignore curve events until pre-registered curve ids exist
                    if (curve === 'curve') break;
                    // Schedule automation
                    schedulers[curve](param, time, value, duration);
                    // Update reactive data
                    if (param.signal) {
                        param.signal.invalidateUntil(
                            curve === 'target' ?
                                time + duration * t60 :
                                time + duration
                        );
                    }
                    break;
                }

                // Plain property: only 'set' assignments apply
                if (curve === 'set') object[name] = value;
                break;
            }
        }

        // Return pooled event view immediately
        event.release();
    }

    /**
    .stop(time)
    Stops all active voices at `time` (defaulting to `context.currentTime`) and
    permanently stops this input stream.
    **/
    stop(time = this.context ? this.context.currentTime : 0) {
        stopVoices(this.#voices, this.#stopTimes, time);
        return super.stop();
    }
}
