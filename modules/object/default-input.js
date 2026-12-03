
import Stream           from 'fn/stream/stream.js';
import { TYPES }        from 'sequence/modules/event/types.js';
import { CURVES }       from 'sequence/modules/event/curves.js';
import { NOTE_ADDRESS, unpackParam, unpackCurve } from 'sequence/modules/event/address.js';
import { toParamName }  from 'sequence/modules/event/params.js';
import { t60 }          from '../constants.js';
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

export default class DefaultInput extends Stream {
    #disown;
    #voices = new Map();
    //#stopTimes = new Float64Array(256);
    //#tokens    = new Float64Array(256);

    constructor(context, object) {
        super();
        this.context = context;
        this.object  = object;

        // Make a callback to set on voices that removes this as owner
        const voices = this.#voices;
        this.#disown = (voice) => {
            // Check that voice really is the voice we have in map (it MUST be!!)
            if (voices.get(voice.eventId) === voice) {
                voices.delete(voice.eventId);
            }
            // Get rid of properties we have set
            voice.eventId = undefined;
            voice.TEMPSTOPTIME = undefined;
        };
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

                // Stop any active voice displaced by a duplicate note id before overwriting
                // WE CAN REMOVE THIS WHEN WE GET UInt32 noteids
                if (id) {
                    const existing = this.#voices.get(id);
                    if (existing) {
                        if (existing.TEMPSTOPTIME === undefined || existing.TEMPSTOPTIME > time) {
                            existing.stop(time);
                            existing.TEMPSTOPTIME = time;
                        }
                        this.#voices.delete(id);
                    }
                }

                // Start voice
                const voice = object.start(time, pitch, gain, offset);
                // If no voice is returned we can go no further
                if (!voice) break;
                // Track notes with an id
                if (id) {
                    // Provide a callback when the voice is stopped
                    voice.onstopped = this.#disown;
                    // Keep event id for O(1) voice cancellation instant map.delete()
                    voice.eventId = id;
                    // Add the voice to voices map
                    this.#voices.set(id, voice);
                }

                // Send to event on to .output('monitor') and any other subscriber
                Stream.push(this, event);
                break;
            }

            case TYPES.stop: {
                // Read internal note id directly from backing Events buffer
                const id = event.events.u8[Event.BYTES * event.index + 23];
                if (!id) {
                    const object = this.object;
                    // id === 0: unaddressed (pitch-matched) stop, e.g. raw MIDI noteoff
                    if (typeof object.stop !== 'function') break;
                    // Call stop on object
                    object.stop(time, event[2], event[3]);
                    // Send to output('monitor') and any other subscriber
                    Stream.push(this, event);
                    break;
                }

                const voice = this.#voices.get(id);
                if (!voice) {
                    // Always forward id-addressed stop (even after voice steal) so monitors stay balanced
                    Stream.push(this, event);
                    break;
                }

                // If time is earlier than any cued stop, recue stop
                if (voice.TEMPSTOPTIME === undefined || time < voice.TEMPSTOPTIME) {
                    // The voice is stopped now but will be removed from the
                    // #voices map when the voice calls .onstopped()
                    voice.stop(time);
                    voice.TEMPSTOPTIME = time;
                }

                Stream.push(this, event);
                break;
            }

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

    //
    stopAllVoices(time) {
        for (const [_id, voice] of this.#voices) {
            // Skip voices who's scheduled stop has passed
            if (time >= voice.TEMPSTOPTIME) continue;
            // Stop the voice at time
            voice.stop(time);
            voice.TEMPSTOPTIME = time;
        }
    }

    /**
    .stop(time)
    Stops all active voices at `time` (defaulting to `context.currentTime`) and
    permanently stops this input stream.
    **/
    stop(time = this.context.currentTime) {
        this.stopAllVoices(time);
        // Empty the map, free up allocations
        this.#voices.clear();
        return super.stop();
    }
}
