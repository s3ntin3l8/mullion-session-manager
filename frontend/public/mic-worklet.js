// The audio-thread half of voice/useHostMicrophone.ts: float samples to 16 bit,
// posted 1024 at a time (64 ms at the context's 16 kHz). A static file because
// the CSP blocks an inlined or blob: module.
const CHUNK = 1024;

class MullionMic extends AudioWorkletProcessor {
  chunk = new Int16Array(CHUNK);
  length = 0;

  process(inputs) {
    for (const value of inputs[0]?.[0] ?? []) {
      const sample = Math.max(-1, Math.min(1, value));
      this.chunk[this.length++] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
      if (this.length === CHUNK) {
        this.port.postMessage(this.chunk.buffer, [this.chunk.buffer]);
        this.chunk = new Int16Array(CHUNK);
        this.length = 0;
      }
    }
    return true;
  }
}

registerProcessor("mullion-mic", MullionMic);
