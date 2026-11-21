
import id      from 'fn/id.js';
import matches from 'fn/matches.js';
import noop    from 'fn/noop.js';
import Stream  from 'fn/stream/stream.js';
import Events, { indexAtBeat, isRateEvent, toTypeNumber }  from '../modules/events.js';
import { beatAtLocation, locationAtBeat } from 'sequence/modules/location.js';


const define = Object.defineProperties;


function stop(sequencer, sequence) {
    sequence.stop(sequencer.stopTime);
    return sequencer;
}

/*
readRates(rates, events)
Rebuilds `rates`, a flat array of `[beat, curve, value, duration]` automation
events as understood by sequence/modules/location.js, from all rate events in
`events`. Soundstage type numbers (set, linear, exponential, target, curve)
coincide with sequence CURVES numbers (step, linear, exponential, target,
curve), so types are copied straight across. Ramps are preserved: the curve
type of a rate event describes the curve *arriving* at it, which is what
location.js expects.

TODO: 'hold' is not yet converted to a step at the running rate, as
SequenceIterator's readRateEvents() does. Share that code once it is exported
from sequence/.
*/

function readRates(rates, events) {
    rates.length = 0;
    rates.push(0, Events.TYPENUMBERS.set, 1, 0);

    let i = 0;
    while (i < events.length) {
        if (isRateEvent(events, i)) {
            // A rate event at beat 0 replaces the default rate
            if (events[i] === 0 && rates.length === 4) {
                rates[1] = toTypeNumber(events[i + 1]);
                rates[2] = events[i + 2];
                rates[3] = events[i + 3];
            }
            else {
                rates.push(events[i], toTypeNumber(events[i + 1]), events[i + 2], events[i + 3]);
            }
        }

        i += Events.SIZE;
    }

    return rates;
}

export default class Sequence extends Stream {
    // TODO: make this an actual events array, but be cautious about how you
    // then loop over it (in Sequencer), as you cannot rely on
    // `events[n] !== undefined` to end a loop
    #buffer = Events.from([], 32);
    #rates  = [0, Events.TYPENUMBERS.set, 1, 0];
    #ratesVersion;

    constructor(events, distributor, transform = id) {
        super();

        this.events = events instanceof Float64Array ?
            events :
            Events.from(events) ;

        this.transform  = transform;
        this.distributor = distributor;

        // Make it a hot pipeable... invent a better way
        this[0] = { push: noop };
    }

    push(frame) {
        // Sequence ain't started yet, do nothing
        if (frame.b2 < this.startLocation) return;

        const events = this.events;
        const distributor = this.distributor;
        let buffer = this.#buffer;

        // Rebuild rates when events have changed. Where events carry no
        // .version we cannot know whether they changed, so rebuild every frame
        // to be sure live changes to rate events are honoured.
        if (events.version === undefined || events.version !== this.#ratesVersion) {
            readRates(this.#rates, events);
            this.#ratesVersion = events.version;
        }

        // Find frame start location
        const l1 = frame.b1 < this.startLocation ?
            this.startLocation :
            frame.b1 ;

        // Find frame start beat
        const b1 = this.beatAtLocation(l1);

        // Find first event for this frame. Binary search, but performed afresh
        // on every frame so that live changes to events are never missed.
        const i1 = indexAtBeat(events, b1);
        let n;

        // Find frame end location
        const l2 = this.stopLocation < frame.b2 ?
            this.stopLocation :
            frame.b2 ;

        // Find frame end beat
        const b2 = this.beatAtLocation(l2);
//console.log(`---------- ${ frame.b1 } ${ frame.b2 } ${ b1 } ${ b2 } ---------`);
        // Read events into buffer
        let time, length;
        n = i1 - Events.SIZE;
        while ((n += Events.SIZE) < events.length && events[n] < b2) {
            // Ignore rate events, they have already been handled
            if (isRateEvent(events, n)) continue;

            // Get time from beat
            time = this.timeAtBeat(events[n]);

            // Keep note of buffer write index
            length = buffer.length;

            // Euston, we may have a problem
            if (length > buffer.maxLength - Events.SIZE) {
                // Double the size of the buffer. It must be backed by a new
                // ArrayBuffer – a view over the old one cannot be any bigger.
                const larger = new Events(2 * buffer.maxLength);
                larger.set(buffer);
                larger.length = length;
                buffer = this.#buffer = larger;
                // TODO: do we pool the old one, or just forget about it?
                console.log('New events buffer created at double size ' + buffer.maxLength);
            }

            // Push event to buffer, writing time in place of beat
            buffer[length] = time;
            buffer.copy(events, n + 1, n + Events.SIZE, length + 1);
        }

        // Distribute buffer when there are things in it
        if (buffer.length) {
            distributor.push(buffer);
            buffer.length = 0;
        }

        // Push this frame to dependents
        Stream.push(this, { t1: frame.t1, t2: frame.t2, b1, b2 });

        // If we have reached .stopLocation, stop the stream
        if (this.stopLocation <= frame.b2) Stream.prototype.stop.apply(this);
    }

    start(location, beat = 0) {
        if (this.startLocation !== undefined) {
            throw new Error('Attempt to start a started ' + this.constructor.name + ' at location ' + location.toFixed(3));
        }

        this.startLocation = location;
        return this;
    }

    stop(location) {
        // Called without a location (eg. by an upstream stream stopping), stop
        // immediately
        if (location === undefined) return super.stop();

        if (this.stopLocation !== undefined && this.stopLocation < location) {
            throw new Error('Attempt to stop a stopped ' + this.constructor.name + ' at location ' + location.toFixed(3));
        }

        // Record stop location. The stream is stopped by .push() when a frame
        // reaches it – stopping it now would detach it from frames before
        // events up to stopLocation have been read.
        this.stopLocation = location;
        return this;
    }

    beatAtLocation(location) {
        return beatAtLocation(this.#rates, location - this.startLocation);
    }

    locationAtBeat(beat) {
        return this.startLocation + locationAtBeat(this.#rates, beat)
    }

    /**
    .beatAtTime(time)
    Returns the beat at a given context `time`.
    **/

    /*
    beatAtTime(time) {
        if (window.DEBUG && time < 0) {
            throw new Error('Head.beatAtTime(time) does not accept -ve time values');
        }

        // Use cached rates if we have them
        const rates    = this.rates || this.events.filter(isRateEvent);
        const headTime = this[-1].beatAtTime ?
            this[-1].beatAtTime(time) :
            time - this.startTime ;

        return beatAtLocation(rates, rate0, headTime - this.startTime);
    }
    */

    /**
    .timeAtBeat(beat)
    Returns the context time at a given `beat`.
    **/
    timeAtBeat(beat) {
        const transport = this[-1];
        if (!transport) throw new Error('Sequence cannot function without transport');
        return transport.timeAtBeat(this.locationAtBeat(beat));
    }
}
