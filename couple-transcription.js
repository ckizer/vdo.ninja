// Runs in the VDO origin. The shell only receives the user's own voice samples.
export function createVoiceCapture(post, muted) {
  let active = null;
  let intent = 0;
  let pending = null;

  function voiceTrack() {
    const tracks = window.session?.streamSrc?.getAudioTracks() || [];
    const screen = typeof screenShareAudioTrack === 'undefined' ? null : screenShareAudioTrack;
    const voices = tracks.filter(track => track.readyState === 'live' && track.id !== screen?.id);
    return voices.length === 1 ? voices[0] : null;
  }
  function sync() {
    if (!active) return;
    const track = voiceTrack();
    if (track !== active.track) {
      active.source?.disconnect();
      active.source = null;
      active.track = track;
      if (track) {
        active.source = active.context.createMediaStreamSource(new MediaStream([track]));
        active.source.connect(active.filter);
      }
    }
    const captureStatus = muted() || (track && !track.enabled) ? 'muted'
      : !track || track.muted || active.context.state !== 'running' ? 'unavailable' : 'capturing';
    active.node.port.postMessage({ deadline: active.deadline, enabled: captureStatus === 'capturing' });
    if (captureStatus !== active.captureStatus) {
      active.captureStatus = captureStatus;
      post('transcription.status', { key: active.key, captureStatus });
    }
  }
  async function close() {
    ++intent;
    pending = null;
    const current = active;
    active = null;
    if (!current) return;
    clearInterval(current.timer);
    current.source?.disconnect();
    current.node.port.postMessage({ close: true });
    await Promise.race([current.closed, new Promise(resolve => setTimeout(resolve, 300))]);
    current.context.removeEventListener('statechange', current.onState);
    for (const node of current.graph) node.disconnect();
    current.node.port.close();
    if (current.ownsContext) await current.context.close().catch(() => {});
  }
  async function run(settings) {
    if (!settings) { await close(); post('transcription.closed', {}); return; }
    if (active?.key === settings.key) {
      active.deadline = settings.deadline;
      sync();
      return;
    }
    if (pending?.key === settings.key) { pending.deadline = settings.deadline; return; }
    await close();
    const generation = ++intent;
    pending = settings;
    // VDO generally already owns a running, gesture-unlocked graph. Connecting
    // one mic source into our own silent branch does not tap any playback nodes.
    const sharedContext = window.session?.audioCtx;
    const ownsContext = !sharedContext?.audioWorklet || sharedContext.state !== 'running';
    const context = ownsContext ? new AudioContext() : sharedContext;
    let graph = [];
    try {
      await context.audioWorklet.addModule(new URL('./couple-transcription.worklet.js', import.meta.url));
      // A browser waiting forever for a user gesture must not hold the recorder.
      await Promise.race([context.resume(), new Promise((_, reject) =>
        setTimeout(() => reject(new Error('AudioContext was not allowed to start')), 4000))]);
      if (generation !== intent || settings.deadline <= Date.now()) {
        if (ownsContext) await context.close();
        return;
      }
      const node = new AudioWorkletNode(context, 'couple-voice-recorder');
      const filter = context.createBiquadFilter();
      const second = context.createBiquadFilter();
      for (const [index, stage] of [filter, second].entries()) {
        stage.type = 'lowpass';
        stage.frequency.value = 6700;
        stage.Q.value = index ? 1.3066 : 0.5412;
      }
      const silent = context.createGain();
      silent.gain.value = 0;
      graph = [filter, second, node, silent];
      filter.connect(second).connect(node).connect(silent).connect(context.destination);
      let resolveClosed;
      const closed = new Promise(resolve => { resolveClosed = resolve; });
      const origin = performance.timeOrigin + performance.now() - context.currentTime * 1000;
      node.port.onmessage = ({ data }) => {
        if (data.closed) { resolveClosed(); return; }
        post('transcription.segment', { key: settings.key, at: origin + data.startSeconds * 1000,
          count: data.count, buffer: data.buffer });
      };
      const onState = () => {
        if (active?.context === context && context.state !== 'running') {
          void close().then(() => post('transcription.error', { reason: 'Microphone capture was interrupted.' }));
        }
      };
      active = { key: settings.key, deadline: pending.deadline, context, ownsContext, graph,
        node, filter, track: null, source: null, closed, onState, timer: setInterval(sync, 200) };
      context.addEventListener('statechange', onState);
      sync();
      post('transcription.started', { key: settings.key });
    } catch (error) {
      for (const node of graph) node.disconnect();
      if (ownsContext) await context.close().catch(() => {});
      if (generation === intent) post('transcription.error', { reason: 'Your microphone could not be recorded on this device.' });
    } finally {
      if (generation === intent) pending = null;
    }
  }
  return { run, sync };
}
