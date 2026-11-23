
import { packAddress, unpackParam, unpackCurve } from 'sequence/modules/event/address.js';
import { CURVES, toCurveName } from 'sequence/modules/event/curves.js';
import { toParamName, toParamNumber } from 'sequence/modules/event/params.js';
import Event, { pool, free } from './event.js';

const BYTES16 = Event.BYTES / 2;
const BYTES32 = Event.BYTES / 4;
const BYTES64 = Event.BYTES / 8;

export default class ControlEvent extends Event {
    static [pool] = null;
    static [free] = null;

    get address() {
        const { events, index } = this;
        return events.u16[BYTES16 * index + 5];
    }

    set address(address) {
        if (address < 16) throw new RangeError(`ControlEvent address ${ address } not a control event address`);
        const { events, index } = this;
        events.u16[BYTES16 * index + 5] = address;
    }

    get param() {
        return toParamName(unpackParam(this.address));
    }

    set param(value) {
        const param = typeof value === 'number' ? value : toParamNumber(value);
        this.address = packAddress(param, unpackCurve(this.address));
    }

    get curve() {
        return toCurveName(unpackCurve(this.address));
    }

    set curve(value) {
        let curve;
        if (typeof value === 'string') {
            if (!(value in CURVES)) throw new Error('ControlEvent curve "' + value + '" not recognised');
            curve = CURVES[value];
        }
        else {
            curve = value;
        }

        this.address = packAddress(unpackParam(this.address), curve);
    }

    get value() {
        const { events, index } = this;
        return events.f32[BYTES32 * index + 4];
    }

    set value(value) {
        const { events, index } = this;
        events.f32[BYTES32 * index + 4] = value;
    }

    get duration() {
        const { events, index } = this;
        return events.f32[BYTES32 * index + 5];
    }

    set duration(duration) {
        const { events, index } = this;
        events.f32[BYTES32 * index + 5] = duration;
    }

    toJSON() {
        const { events, index } = this;
        return [
            events.f64[BYTES64 * index],
            events.u32[BYTES32 * index + 2],
            events.f32[BYTES32 * index + 4],
            events.f32[BYTES32 * index + 5]
        ];
    }
}
