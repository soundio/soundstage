# Sample Maps

A sample map is a JSON document describing an instrument's audio samples and
how they map across note and velocity (gain) ranges. See
[`samples.json`](./samples.json) for a full drum-kit example and
[`../sample-map.js`](../sample-map.js) for the runtime node implementation.

## Top-level properties

| Property | Type | Description |
|---|---|---|
| `name` | `string` | Human-readable instrument name. |
| `author` | `string` | Attribution / author metadata. |
| `url` | `string` | Canonical URL of the sample map itself. |
| `base` | `string` | Optional base URL used to resolve relative region `src` / `srclow` paths (falls back to `url` or the fetched JSON URL). |
| `detuneable` | `boolean` | *(Draft — naming TBD)* Whether voices wire an audio-rate `detune` bus to each `AudioBufferSourceNode.detune`. Defaults to `true`. |
| `regions` | `Array<Region>` | List of sample regions matched on note onset. |

### Note on `detuneable`

Connecting an audio-rate signal (such as `Polyphonic`'s shared pitch-bend bus)
to `AudioBufferSourceNode.detune` forces Web Audio off its fast block-rate
resampling path onto per-sample `2^(detune / 1200)` computation for every active
voice.

Under heavy polyphony this adds noticeable audio-thread CPU load. Setting
`detuneable: false` (for percussive instruments, drum kits, or dense passages
that don't need live pitch bend / vibrato) skips allocating the `detune` bus and
leaves `bufferNode.detune` unconnected so resampling stays at block rate.

> **Open design question:** Final property name (`detuneable` vs
> `pitchbendable` / `tuneable` / etc.) and whether `SampleMap` should read this
> from the sample map JSON itself in addition to `data.detuneable` in the voice
> definition.

## Region properties

Each entry in `regions` describes one sample asset and the note/gain window it
responds to:

| Property | Type | Default | Description |
|---|---|---|---|
| `src` | `string` | — | Path or URL to the full-quality audio file (e.g. `.wav`). Relative paths resolve against `base` (falling back to `url`). Legacy `url` is converted to `src` on import. |
| `srclow` | `string` | — | Optional lower-bandwidth asset (e.g. `.m4a`). Preferred by `SampleMap` when present, falling back to `src`. Legacy `urlloq` is converted to `srclow` on import. |
| `frequency` | `number \| string` | `undefined` | Root pitch of the recorded sample (Hz or note name such as `"C4"`, `"Bb1"`). Used to compute `playbackRate` for pitched notes; omit for unpitched one-shots. |
| `gain` | `number` | `1` | Per-region linear gain trim. |
| `attack` | `number` | `0` | Attack duration in seconds (`attackAtTime`). |
| `release` | `number` | `0` | Release decay duration (`t60`) in seconds on note stop (`releaseAtTime60`). |
| `mute` | `number` | `0` | Mute fade duration in seconds (for mute groups / choke behaviour). |
| `mutegroup` | `string` | — | Optional choke group identifier (e.g. `"hihat"`). |
| `noterange` | `number \| string \| Array` | — | Single note, `[min, max]`, or 4-element crossfade `[fadeInStart, fullStart, fullEnd, fadeOutEnd]`. |
| `gainrange` | `Array<number \| string>` | — | Velocity/gain range (linear or dB strings such as `"-20dB"`), 2-element hard range or 4-element crossfade `[fadeInStart, fullStart, fullEnd, fadeOutEnd]`. |
| `loopStart` | `number` | `0` | Loop start time in seconds. Setting `loopStart` or `loopEnd` enables looping. |
| `loopEnd` | `number` | `0` | Loop end time in seconds. |
