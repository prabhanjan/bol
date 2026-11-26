// Turns the microphone's float samples into what the recognizer wants: signed 16-bit PCM, little-endian,
// one channel. The audio context runs at 16 kHz, so the rate is already right by the time this sees it.
//
// Its own file, not a blob: the page's content policy only allows scripts from the app itself.

class BolPcm extends AudioWorkletProcessor {
	process(inputs) {
		const input = inputs[0] && inputs[0][0]
		if (input == null) return true
		const pcm = new Int16Array(input.length)
		let sum = 0
		for (let i = 0; i < input.length; i++) {
			const sample = Math.max(-1, Math.min(1, input[i]))
			sum += sample * sample
			pcm[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff
		}
		this.port.postMessage({ pcm: pcm.buffer, level: Math.sqrt(sum / input.length) }, [pcm.buffer])
		return true
	}
}

registerProcessor('bol-pcm', BolPcm)
