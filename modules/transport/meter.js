
import nothing from 'fn/nothing.js';
import Event   from 'sequence/modules/event.js';


const assign = Object.assign;
const freeze = Object.freeze;
const meter0 = freeze({ 0: 0, 1: 'meter', 2: 4, 3: 1, bar: 0 });


// THIS FILE HAS MOVED TO THE SEQUENCE REPO!!
console.log('Deprecated meter.js, moved to sequence/modules/meter.js');


export function barAtBeat(events, beat) {
    let barCount = 0;
    let event = meter0;
    let n = -1;

    while (events[++n] && events[n][0] < beat) {
        barCount += Math.floor((events[n][0] - event[0]) / event[2]) ;
        event = events[n];
    }

    return barCount + (beat - event[0]) / event[2];
}

export function beatAtBar(events, bar) {
    let barCount = 0;
    let event = meter0;
    let n = -1;

    while (events[++n]) {
        const bars = barCount + (events[n][0] - event[0]) / event[2] ;
        if (bars >= bar) { break; }
        barCount = bars;
        event = events[n];
    }

    return event[0] + (bar - barCount) * event[2];
}

export default function Meter(events) {
    this.events = events;
}

assign(Meter.prototype, {
    /**
    .barAtBeat(beat)
    Returns the bar number at a given `beat`.
    **/
    barAtBeat: function(beat) {
        return barAtBeat(this.events && this.events.filter(Event.isMeter) || nothing, beat);
    },

    /**
    .beatAtBar(bar)
    Returns the beat at the start of a given `bar`.
    **/
    beatAtBar: function(bar) {
        return beatAtBar(this.events && this.events.filter(Event.isMeter) || nothing, bar);
    },

    /**
    .meterAtTime()
    **/
    meterAtTime: function(time) {
        const { meters } = Privates(this);
        const beat = this.beatAtTime(time);

        let n = -1;
        while(++n < meters.length && meters[n][0] <= beat);
        console.log(time, beat, n, meters[n]);
        return meters[n - 1];
    }
});
