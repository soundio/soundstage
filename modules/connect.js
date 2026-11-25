
/**
connect(source, [output, [input,]] target, ...)

Recursively connects a chain of `AudioNode`s (and terminal `AudioParam`s):

- `connect(a, b, c)` connects nodes `a → b → c`, default channels `0`
- `connect(a, 1, b)` connects node `a` channel `1` to `b`, an AudioNode or AudioParam
- `connect(a, 0, 1, b)` connects node `a` channel `0` to node `b` channel `1`
**/

export function connect() {
    // (source)
    if (arguments.length < 2) return;

    if (typeof arguments[1] === 'number') {
        if (typeof arguments[2] === 'number') {
            // (source, o, i, target, ...)
            const [source, o, i, target, ...rest] = arguments;
            source.connect(target, o, i);
            return connect(target, ...rest);
        }

        // (source, o, target, ...)
        const [source, o, target, ...rest] = arguments;
        source.connect(target, o);
        return connect(target, ...rest);
    }

    // (source, target, ...)
    const [source, target, ...rest] = arguments;
    source.connect(target);
    return connect(target, ...rest);
}

/**
disconnect(source, [output, [input,]] target, ...)

Mirrors `connect()` to recursively disconnect a chain of `AudioNode`s (and
terminal `AudioParam`s). Fewer than 2 arguments is a no-op.
**/

export function disconnect() {
    // (source)
    if (arguments.length < 2) return;

    if (typeof arguments[1] === 'number') {
        if (typeof arguments[2] === 'number') {
            // (source, o, i, target, ...)
            const [source, o, i, target, ...rest] = arguments;
            source.disconnect(target, o, i);
            return disconnect(target, ...rest);
        }

        // (source, o, target, ...)
        const [source, o, target, ...rest] = arguments;
        source.disconnect(target, o);
        return disconnect(target, ...rest);
    }

    // (source, target, ...)
    const [source, target, ...rest] = arguments;
    source.disconnect(target);
    return disconnect(target, ...rest);
}
