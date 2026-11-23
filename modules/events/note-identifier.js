
/**
NoteIdentifier()

Per-target voice-id allocator keyed by u16 target id.

Each active target gets a 9-word Uint32Array (36 bytes):
  state[0..7] : 256-bit (32-byte) occupancy bitmap for voice ids 1..255
                (bit 0 is unused; id 0 means unaddressed / pitch-matched).
                Bit `id` is word `id >>> 5`, mask `1 << (id & 31)`.
  state[8]    : monotonic cursor (last issued id, 0..255).

Advancing the cursor monotonically avoids immediately reusing a just-freed id
inside the same scheduling frame. Testing the occupancy bit lets a long held
note survive 255+ short notes wrapping past it on the same target. If all 255
voices on one target are genuinely active simultaneously, `.createId()` steals
the next cursor slot.
**/

export default class NoteIdentifier {
    #ids = {};

    /**
    .createId(target = 0)
    Mints the next free voice id (`1..255`) for `target`, advancing a monotonic
    cursor and skipping any id whose occupancy bit is still set. Marks the
    returned id as occupied until cleared by `.deleteId()`. If all 255 ids for
    `target` are occupied simultaneously, steals the next cursor slot. Id `0`
    is never returned (reserved for pitch-matched notes).
    **/

    createId(target = 0) {
        let state = this.#ids[target];
        if (!state) {
            state = new Uint32Array(9);
            this.#ids[target] = state;
        }

        let id = state[8];
        for (let n = 0; n < 255; n++) {
            id = ((id + 1) & 0xFF) || 1;
            const word = id >>> 5;
            const mask = 1 << (id & 31);
            if ((state[word] & mask) === 0) {
                state[word] |= mask;
                state[8] = id;
                return id;
            }
        }

        // All 255 voices are active simultaneously - steal the next slot
        id = ((state[8] + 1) & 0xFF) || 1;
        state[8] = id;
        return id;
    }

    /**
    .deleteId(target, id)
    Clears the occupancy bit for voice `id` (`1..255`) on `target`, making it
    eligible for reuse on a future wrap.
    **/

    deleteId(target, id) {
        if (!id) return;
        const state = this.#ids[target];
        if (state) state[id >>> 5] &= ~(1 << (id & 31));
    }
}
