
// Test suite entry point. Run with `deno test` (or `deno test -c deno.local.json`
// to test against local sibling dependency repos). Comment out any import below
// to skip that file's tests.

import './modules/connect/test.js';
import './modules/context/test.js';
import './modules/events/test.js';
import './modules/sequencer/test.js';
import './modules/distributor/test.js';
import './modules/stage-object/test.js';
import './modules/sequence-object/test.js';
import './modules/soundstage/test.js';
import './modules/dsp/test.js';
import './nodes/test/voice.js';
import './objects/test/midi-in.js';
