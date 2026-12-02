
import Stream           from 'fn/stream/stream.js';
import { TYPES }        from 'sequence/modules/event/types.js';
import { CURVES }       from 'sequence/modules/event/curves.js';
import { NOTE_ADDRESS, unpackParam, unpackCurve } from 'sequence/modules/event/address.js';
import { toParamName }  from 'sequence/modules/event/params.js';
import { t60 }          from '../constants.js';
import { TOKEN }        from '../playable.js';
import Event            from '../events/event.js';
import { isAudioParamLike, schedulers } from '../param.js';

/**
DefaultInput(context, object)

Default leaf event input (`input(0)`) for a `StageObject`. Receives pooled
`Event` views whose timestamps and durations are already in AudioContext
seconds, and dispatches them onto `object`:

```
event (seconds) ---> DefaultInput ---> target.start(time, pitch, gain[, offset])
                          |               -> stored in #voices[id] (1..255)
                          +-----------> #voices[id].stop(time)   (id > 0)
                          |               or target.stop(time, pitch, gain) (id = 0)
                          +-----------> AudioParam scheduler / property set (control)
```

Extends hot `Stream` so stopping an upstream `Sequencer` leaves the object
input alive.
**/


function stopVoices(voices, stopTimes, tokens, time) {
    // Stop every active or future-cued voice slot and clear its reference
    for (let id = 1; id < 256; id++) {
        const voice = voices[id];
        if (voice) {
            // Skip voices whose stop has passed or that were stolen and recycled for another note
            if (stopTimes[id] > time && (!tokens[id] || voice[TOKEN] === tokens[id])) {
                voice.stop(time);
            }
            voices[id]    = undefined;
            stopTimes[id] = 0;
            tokens[id]    = 0;
        }
    }
}


export default class DefaultInput extends Stream {
    #voices    = new Array(256);
    #stopTimes = new Float64Array(256);
    #tokens    = new Float64Array(256);

    constructor(context, object) {
        super();
        this.context = context || null;
        this.object  = object;
    }

    /**
    .push(event)
    Dispatches a pooled `Event` view (in AudioContext seconds) onto
    `this.object`.
    **/
    push(event) {
        const object = this.object;
        let time     = event[0];

        switch (event[1]) {
            case TYPES.start: {
                // Skip targets that cannot start notes
                if (typeof object.start !== 'function') {
                    console.warn(`Object has no .start() - event ${ event } dropped`);
                    break;
                }

                const context = this.context;
                const pitch   = event[2];
                const gain    = event[3];
                const id      = event.events.u8[Event.BYTES * event.index + 23];

                // If time is before currentTime we offset start by the difference
                const offset = time < context.currentTime ?
                    context.currentTime - time :
                    0 ;

                if (offset) time = context.currentTime;

                // Voice-stealing guard: stop any displaced voice still active at time
                if (id) {
                    const existing = this.#voices[id];
                    if (existing) {
                        if (this.#stopTimes[id] > time && (!this.#tokens[id] || existing[TOKEN] === this.#tokens[id])) {
                            existing.stop(time);
                        }
                        this.#voices[id]    = undefined;
                        this.#stopTimes[id] = 0;
                        this.#tokens[id]    = 0;
                    }
                }

                // Start voice and track stoppable handle + activation token by note id
                const voice = offset ?
                    object.start(time, pitch, gain, offset) :
                    object.start(time, pitch, gain) ;

                if (id && voice && typeof voice.stop === 'function') {
                    this.#voices[id]    = voice;
                    this.#stopTimes[id] = Infinity;
                    this.#tokens[id]    = voice[TOKEN] || 0;
                }

                if (voice) {
                    Stream.push(this, event);
                }

                break;
            }

            case TYPES.stop: {
                // Read internal note id directly from backing Events buffer
                const id = event.events.u8[Event.BYTES * event.index + 23];
                if (id) {
                    const voice = this.#voices[id];
                    if (voice) {
                        // Ignore stale voice.stop when pooled voice was stolen and restarted for another note
                        if (this.#tokens[id] && voice[TOKEN] !== this.#tokens[id]) {
                            this.#voices[id]    = undefined;
                            this.#stopTimes[id] = 0;
                            this.#tokens[id]    = 0;
                        }
                        else {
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
                                this.#tokens[id]    = 0;
                            }
                        }
                    }

                    // Always forward id-addressed stop (even after voice steal) so monitors stay balanced
                    Stream.push(this, event);
                    break;
                }

                // id === 0: unaddressed (pitch-matched) stop, e.g. raw MIDI noteoff
                if (typeof object.stop !== 'function') {
                    console.warn(`Object has no .stop() - event ${ event } dropped`);
                    break;
                }

                object.stop(time, event[2], event[3]);
                Stream.push(this, event);
                break;
            }

            // chord — disabled until StageObjects implement .chord()
            /*
            case TYPES.chord: {
                if (typeof object.chord === 'function') {
                    object.chord(time, event[2], event[3], event[4]);
                }
                break;
            }
            */

            case TYPES.control: {
                const addr = event[2];
                // Reserved note-id control (0xFF00..0xFFFF) — per-note expression
                if (addr >= NOTE_ADDRESS) break;

                // Ignore unknown object properties
                const name = toParamName(unpackParam(addr));
                if (!name || !(name in object)) {
                    console.warn(`Object has no property .${ name } - event ${ event } dropped`);
                    break;
                }

                const curve    = unpackCurve(addr);
                const value    = event[3];
                const duration = event[4];
                const param    = object[name];

                // Schedule AudioParam automation and invalidate its signal
                if (isAudioParamLike(param)) {
                    // Ignore curve events until pre-registered curve ids exist
                    if (curve === CURVES.curve) break;
                    // Schedule automation
                    schedulers[curve](param, time, value, duration);
                    // Update reactive data
                    if (param.signal) {
                        param.signal.invalidateUntil(
                            curve === CURVES.target ?
                                time + duration * t60 :
                                time + duration
                        );
                    }
                    break;
                }

                // Plain property: only 'set' assignments apply
                if (curve === CURVES.set) object[name] = value;
                break;
            }
        }
    }

    /**
    .stop(time)
    Stops all active voices at `time` (defaulting to `context.currentTime`) and
    permanently stops this input stream.
    **/
    stop(time = this.context ? this.context.currentTime : 0) {
        stopVoices(this.#voices, this.#stopTimes, this.#tokens, time);
        return super.stop();
    }
}
