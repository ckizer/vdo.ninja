// Each message is an independently decodable mono WAV. Keep the render thread
// bounded to five seconds and use the AudioContext frame clock for alignment.
const outputRate = 16000;
class CoupleVoiceRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Int16Array(outputRate * 5);
    this.used = 0;
    this.phase = 0;
    this.firstFrame = 0;
    this.deadline = 0;
    this.enabled = false;
    this.port.onmessage = ({ data }) => {
      if (data.close) {
        this.flush();
        this.port.postMessage({ closed: true });
        this.enabled = false;
        this.deadline = 0;
        return;
      }
      if (!data.enabled || Date.now() >= this.deadline) this.flush();
      this.enabled = data.enabled;
      this.deadline = data.deadline;
    };
  }
  flush() {
    if (!this.used) return;
    const length = this.used * 2;
    const buffer = new ArrayBuffer(44 + length);
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    const tag = (offset, text) => {
      for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
    };
    tag(0, 'RIFF');
    view.setUint32(4, length + 36, true);
    tag(8, 'WAVE');
    tag(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, outputRate, true);
    view.setUint32(28, outputRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    tag(36, 'data');
    view.setUint32(40, length, true);
    for (let i = 0; i < this.used; i++) view.setInt16(44 + i * 2, this.samples[i], true);
    this.port.postMessage({ buffer, startSeconds: this.firstFrame / sampleRate, count: this.used }, [buffer]);
    this.used = 0;
  }
  process(inputs) {
    const channels = inputs[0];
    if (!this.enabled || Date.now() >= this.deadline || !channels?.length) {
      this.flush();
      this.phase = 0;
      return true;
    }
    for (let i = 0; i < channels[0].length; i++) {
      this.phase += outputRate;
      if (this.phase < sampleRate) continue;
      this.phase -= sampleRate;
      if (!this.used) this.firstFrame = currentFrame + i;
      let mono = 0;
      for (const channel of channels) mono += channel[i];
      const sample = Math.max(-1, Math.min(1, mono / channels.length));
      this.samples[this.used++] = Math.round(sample * (sample < 0 ? 32768 : 32767));
      if (this.used === this.samples.length) this.flush();
    }
    return true;
  }
}
registerProcessor('couple-voice-recorder', CoupleVoiceRecorder);
