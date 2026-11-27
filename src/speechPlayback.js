export class SpeechPlayback {
  constructor({ playAudio, playPcm, onFinished, onChange = () => {}, onCancelled = () => {} }) {
    this.playAudio = playAudio;
    this.playPcm = playPcm;
    this.onFinished = onFinished;
    this.onChange = onChange;
    this.onCancelled = onCancelled;
    this.speeches = new Map();
    this.chain = Promise.resolve();
  }

  get busy() {
    return this.speeches.size > 0;
  }

  handle(message) {
    const { speechId } = message;
    if (typeof speechId !== 'string' || !speechId) return;
    if (message.type === 'speech_start') {
      if (!this.speeches.has(speechId)) {
        this.speeches.set(speechId, { speechId, chunks: [], pending: 0, ended: false,
          controller: new AbortController(), emotion: 'netral', origin: message.origin || 'conversation' });
        this.onChange();
      }
      return;
    }
    const speech = this.speeches.get(speechId);
    if (speech && message.type === 'stop_speech') {
      speech.ended = true;
      speech.chunks = [];
      speech.controller.abort();
      speech.pcm?.discard();
      speech.pcm = null;
      this.onCancelled(speechId);
      this.checkFinished(speech);
      return;
    }
    if (!speech || speech.ended) return;
    if (message.type === 'audio_start') this.startPcm(speech, message);
    else if (message.type === 'audio_output') {
      if (speech.pcm) speech.pcm.push(message.data);
      else speech.chunks.push(message.data);
    } else if (message.type === 'emotion') speech.emotion = message.emotion;
    else if (message.type === 'audio_end') {
      if (!this.endPcm(speech)) this.flush(speech, message.emotion, message);
    } else if (message.type === 'speech_end') {
      speech.ended = true;
      this.endPcm(speech);
      this.flush(speech);
      this.checkFinished(speech);
    }
  }

  startPcm(speech, message) {
    const { format, sampleRate, emotion = speech.emotion } = message;
    if (!this.playPcm || speech.pcm || format !== 'pcm'
      || !Number.isSafeInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000) return;
    let input;
    const stream = new ReadableStream({
      start(controller) { input = controller; },
      cancel() { input = null; },
    });
    speech.pcm = {
      push: data => input?.enqueue(data),
      close: () => input?.close(),
      discard: () => input?.error(speech.controller.signal.reason),
    };
    const options = { ...this.segmentOptions(speech, message), sampleRate };
    this.enqueue(speech, () => this.playPcm(stream, emotion, options));
  }

  endPcm(speech) {
    if (!speech.pcm) return false;
    speech.pcm.close();
    speech.pcm = null;
    return true;
  }

  flush(speech, emotion = speech.emotion, metadata = {}) {
    if (!speech.chunks.length) return;
    const chunks = speech.chunks;
    speech.chunks = [];
    const options = this.segmentOptions(speech, metadata);
    this.enqueue(speech, () => this.playAudio(chunks, emotion, options));
  }

  segmentOptions(speech, metadata) {
    return { signal: speech.controller.signal, speechId: speech.speechId,
      segmentId: metadata.segmentId, pauseBeforeMs: Math.max(0, Math.min(400, Number(metadata.pauseBeforeMs) || 0)),
      pauseAfterMs: Math.max(0, Math.min(400, Number(metadata.pauseAfterMs) || 0)),
      register: metadata.register, stage: metadata.stage, partId: metadata.partId,
      origin: speech.origin };
  }

  enqueue(speech, play) {
    speech.pending++;
    this.chain = this.chain.then(async () => {
      if (this.speeches.get(speech.speechId) !== speech) return;
      try {
        if (!speech.controller.signal.aborted) await play();
      } catch (err) {
        if (!speech.controller.signal.aborted) console.error('[playback]', err.message);
      } finally {
        speech.pending--;
        this.checkFinished(speech);
      }
    });
  }

  checkFinished(speech) {
    if (!speech.ended || speech.pending || this.speeches.get(speech.speechId) !== speech) return;
    this.speeches.delete(speech.speechId);
    this.onFinished(speech.speechId);
    this.onChange();
  }

  reset() {
    for (const speech of this.speeches.values()) {
      speech.controller.abort();
      speech.pcm?.discard();
      this.onCancelled(speech.speechId);
    }
    this.speeches.clear();
    this.onChange();
  }
}

export class TurnState {
  constructor() {
    this.state = 'idle';
    this.turnId = null;
  }

  handle(message) {
    if (message.type === 'conversation_state' || message.type === 'input_rejected') {
      this.state = message.state || 'idle';
      this.turnId = message.turnId || null;
      return true;
    }
    if (message.type === 'turn_cancelled' && message.turnId === this.turnId) {
      this.state = 'idle';
      this.turnId = null;
      return true;
    }
    return !message.turnId || message.turnId === this.turnId;
  }

  playbackState(playback) {
    return playback.busy ? 'speaking' : this.state;
  }
}
