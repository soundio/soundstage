
/**
config
Shared runtime configuration for Soundstage.
**/

export default {
    // Offset in seconds added to AudioContext output timestamps when mapping
    // DOM timestamps (e.g. `performance.now()`, `event.timeStamp`) to audio
    // time. `0` aligns strictly to speaker output; positive values shift live
    // starts toward `context.currentTime` to preserve attack transients.
    latencyCompensationOffset: 0
};
