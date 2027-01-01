/**
 * The microphone as OpenAI wants it: mono PCM16, a tenth of a second at a time.
 * The context it runs in is already at 24 kHz, so there is nothing to resample.
 * In `public/` rather than imported: Vite would inline a file this small as a
 * `data:` URL, which the page's `script-src 'self'` refuses.
 */
class Pcm extends AudioWorkletProcessor {
  constructor() {
    super()
    this.buf = new Int16Array(2400)
    this.at = 0
    this.sum = 0
    // The last words are said just before the stop: hand over the part-filled block.
    this.port.onmessage = () => {
      this.flush()
      this.port.postMessage({ done: true })
    }
  }

  flush() {
    if (!this.at) return
    const pcm = this.buf.slice(0, this.at).buffer
    this.port.postMessage({ pcm, level: Math.sqrt(this.sum / this.at) }, [pcm])
    this.at = 0
    this.sum = 0
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (!ch) return true
    for (let i = 0; i < ch.length; i++) {
      const s = Math.max(-1, Math.min(1, ch[i]))
      this.buf[this.at++] = s < 0 ? s * 0x8000 : s * 0x7fff
      this.sum += s * s
      if (this.at === this.buf.length) this.flush()
    }
    return true
  }
}
registerProcessor('pcm', Pcm)
