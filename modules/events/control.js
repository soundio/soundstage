
import { TYPES } from 'sequence/modules/event/types.js';
import { CURVES, toCurveName, toCurveNumber } from 'sequence/modules/event/curves.js';
import { packAddress, unpackParam, unpackCurve } from 'sequence/modules/event/address.js';
import { toParamName, toParamNumber } from 'sequence/modules/event/params.js';
import { stringify } from 'sequence/modules/event/event.js';
import Event, { pool, free } from './event.js';

const define  = Object.defineProperties;
const BYTES16 = Event.BYTES / 2;
const BYTES32 = Event.BYTES / 4;

export default class ControlEvent extends Event {
    static [pool] = null;
    static [free] = null;

    // Direct numeric accessors: [2] packed address, [3] value, [4] duration
    get [2]() {
        const { events, index } = this;
        return events.u16[BYTES16 * index + 5];
    }

    set [2](address) {
        if (address < 16) throw new RangeError(`ControlEvent address ${ address } not a control event address`);
        const { events, index } = this;
        events.u16[BYTES16 * index + 5] = address;
    }

    get [3]() {
        const { events, index } = this;
        return events.f32[BYTES32 * index + 4];
    }

    set [3](value) {
        const { events, index } = this;
        events.f32[BYTES32 * index + 4] = value;
    }

    get [4]() {
        const { events, index } = this;
        return events.f32[BYTES32 * index + 5];
    }

    set [4](duration) {
        const { events, index } = this;
        events.f32[BYTES32 * index + 5] = duration;
    }

    // Interpreted named accessors matching sequence/modules/event/control.js
    get address() {
        return `${ this.name }.${ this.curve }`;
    }

    set address(addr) {
        if (typeof addr === 'string') {
            const parts = addr.split('.');
            this[2] = packAddress(
                toParamNumber(parts[0]),
                parts[1] ? toCurveNumber(parts[1]) : 0
            );
        }
        else {
            this[2] = parseInt(addr, 10);
        }
    }

    get name() {
        return toParamName(unpackParam(this[2]));
    }

    set name(value) {
        const param = typeof value === 'number' ? value : toParamNumber(value);
        this[2] = packAddress(param, unpackCurve(this[2]));
    }

    get curve() {
        return toCurveName(unpackCurve(this[2]));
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

        this[2] = packAddress(unpackParam(this[2]), curve);
    }

    get value() {
        return this[3];
    }

    set value(value) {
        this[3] = value;
    }

    get duration() {
        const curve = unpackCurve(this[2]);
        return curve === CURVES.target || curve === CURVES.curve ?
            this[4] :
            0 ;
    }

    set duration(duration) {
        this[4] = parseFloat(duration);
    }

    toString() {
        const curve = this.curve;
        return curve === 'cancel' || curve === 'hold' ? `${ super.toString() } control ${ this.address }` :
            curve === 'set' ?    `${ super.toString() } control ${ this.name } ${ stringify(this[3]) }` :
            curve === 'target' ? `${ super.toString() } control ${ this.address } ${ stringify(this[3]) } ${ stringify(this[4]) }` :
                                 `${ super.toString() } control ${ this.address } ${ stringify(this[3]) }` ;
    }
}

define(ControlEvent.prototype, {
    1:    { value: TYPES.control },
    type: { value: 'control' }
});
