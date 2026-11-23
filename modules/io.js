
/**
IO, IONAMES, registerInOut(name), toInOutNumber(io), toInOutName(io)

1-byte (`0..255`) registry of named event inputs and outputs for `StageObject`s:

```
  0        : 'default'  (primary event input/output; Distributor routes here)
  1..16    : '1'..'16'  (numbered channels / MIDI 1..16 / splitter / harmoniser)
  17..127  : standard semantic input/output names
  128..255 : dynamically registered custom names via registerInOut(name)
```
**/


export const IO = {
    'default':   0,
    '1':         1,
    '2':         2,
    '3':         3,
    '4':         4,
    '5':         5,
    '6':         6,
    '7':         7,
    '8':         8,
    '9':         9,
    '10':        10,
    '11':        11,
    '12':        12,
    '13':        13,
    '14':        14,
    '15':        15,
    '16':        16,

    // Standard semantic inputs/outputs (17..127)
    'events':    17,
    'notes':     18,
    'chords':    19,
    'control':   20,
    'clock':     21,
    'trigger':   22,
    'gate':      23,
    'sync':      24,
    'monitor':   25,
    'record':    26,
    'sidechain': 27
};

export const IONAMES = Object.create(null);
for (const [name, id] of Object.entries(IO)) {
    IONAMES[id] = name;
}


let nextDynamicId = 128;

/**
registerInOut(name)
Registers a custom input/output `name` in the dynamic range (`128..255`) and
returns its 1-byte number. Idempotent if `name` is already registered.
**/
export function registerInOut(name) {
    if (typeof name !== 'string' || !name.length) {
        throw new TypeError('registerInOut() requires a non-empty string name');
    }

    if (name in IO) return IO[name];

    if (nextDynamicId > 255) {
        throw new RangeError('registerInOut() 1-byte IO registry full (max 256 entries)');
    }

    const id = nextDynamicId++;
    IO[name]    = id;
    IONAMES[id] = name;
    return id;
}

/**
toInOutNumber(io = 0)
Resolves an input/output name (string) or number (`0..255`) to its 1-byte
number. Numeric string `'0'` resolves to `0` (`'default'`).
**/
export function toInOutNumber(io = 0) {
    if (typeof io === 'number') {
        if (io < 0 || io > 255 || (io | 0) !== io) {
            throw new RangeError('IO number out of range (0..255): ' + io);
        }
        return io;
    }

    if (typeof io === 'string') {
        if (io in IO) return IO[io];
        if (io === '0') return 0;
        throw new Error('Unregistered IO name "' + io + '"');
    }

    throw new TypeError('Invalid IO identifier: ' + io);
}

/**
toInOutName(io = 0)
Returns the canonical string name for an input/output number or name.
**/
export function toInOutName(io = 0) {
    const id = toInOutNumber(io);
    return IONAMES[id] !== undefined ? IONAMES[id] : String(id);
}
