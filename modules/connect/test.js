
import {
    assertEquals as equals,
    assertStrictEquals as is,
    assertThrows as throws
} from 'jsr:@std/assert@1';

import { connect, disconnect } from '../connect.js';


function mockNode(label) {
    const calls = [];
    const node = {
        label,
        calls,
        gain: { label: label + '.gain' },
        connect(...args) {
            // Simulate Web Audio throwing when target is missing
            if (!args[0]) throw new TypeError('Target is required');
            calls.push(['connect', args[0].label, ...args.slice(1)]);
            return args[0];
        },
        disconnect(...args) {
            calls.push(args.length ? ['disconnect', args[0].label, ...args.slice(1)] : ['disconnect']);
        }
    };
    return node;
}


Deno.test('connect() wires chains with 0, 1, and 2 channel indices', () => {
    const n1       = mockNode('n1');
    const n2       = mockNode('n2');
    const n3       = mockNode('n3');
    const splitter = mockNode('splitter');
    const rdelay   = mockNode('rdelay');
    const merger   = mockNode('merger');
    const wet      = mockNode('wet');
    const output   = mockNode('output');

    // Single node base case is a no-op returning undefined
    is(connect(n1), undefined);
    equals(n1.calls, []);

    // Chain ending at an AudioParam with 1 output index: connect(n1, n2, 2, n3.gain)
    is(connect(n1, n2, 2, n3.gain), undefined);
    equals(n1.calls, [['connect', 'n2']]);
    equals(n2.calls, [['connect', 'n3.gain', 2]]);
    equals(n3.calls, []);

    // Mixed 1-index, 2-index, and 0-index chain: splitter[1] -> rdelay[0] -> merger[1] -> wet -> output
    is(connect(splitter, 1, rdelay, 0, 1, merger, wet, output), undefined);
    equals(splitter.calls, [['connect', 'rdelay', 1]]);
    equals(rdelay.calls,   [['connect', 'merger', 0, 1]]);
    equals(merger.calls,   [['connect', 'wet']]);
    equals(wet.calls,      [['connect', 'output']]);
    equals(output.calls,   []);

    // Missing target throws instead of silently swallowing broken wiring
    throws(() => connect(n1, undefined), TypeError);
    throws(() => connect(n1, 1), TypeError);
});

Deno.test('disconnect() mirrors connect() chains and is a no-op with < 2 arguments', () => {
    const splitter = mockNode('splitter');
    const rdelay   = mockNode('rdelay');
    const merger   = mockNode('merger');
    const wet      = mockNode('wet');
    const output   = mockNode('output');

    // Single argument is a no-op (must be explicit with >= 2 arguments)
    is(disconnect(output), undefined);
    equals(output.calls, []);

    // Chain disconnects each hop matching connect()
    is(disconnect(splitter, 1, rdelay, 0, 1, merger, wet, output), undefined);
    equals(splitter.calls, [['disconnect', 'rdelay', 1]]);
    equals(rdelay.calls,   [['disconnect', 'merger', 0, 1]]);
    equals(merger.calls,   [['disconnect', 'wet']]);
    equals(wet.calls,      [['disconnect', 'output']]);
    equals(output.calls,   []);
});
