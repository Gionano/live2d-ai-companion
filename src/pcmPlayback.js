import { pauseSeconds, scheduleAudioBuffer } from './audioClock.js';

const START_BUFFER_SECONDS = 0.12;
const BYTES_PER_SAMPLE = 2;

function decodePcm(context, chunks, byteLength, sampleRate) {
  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const frames = Math.floor(byteLength / BYTES_PER_SAMPLE);
  const buffer = context.createBuffer(1, frames, sampleRate);
  const samples = buffer.getChannelData(0);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < frames; index++) {
    samples[index] = view.getInt16(index * BYTES_PER_SAMPLE, true) / 32768;
  }
  return { buffer, remainder: bytes.slice(frames * BYTES_PER_SAMPLE) };
}

export async function playPcmStream(context, stream, { sampleRate, destination, signal,
  earliestStart = 0, pauseBeforeMs = 0, pauseAfterMs = 0, decodeChunk = chunk => chunk,
  onSchedule = () => {} }) {
  const reader = stream.getReader();
  const active = new Set();
  const chunks = [];
  const startBytes = Math.ceil(sampleRate * START_BUFFER_SECONDS) * BYTES_PER_SAMPLE;
  let byteLength = 0;
  let started = false;
  let endAt = earliestStart;
  let resolveCancelled;
  const cancelled = new Promise(resolve => { resolveCancelled = resolve; });
  const cancel = () => {
    for (const clip of active) clip.cancel();
    void reader.cancel().catch(() => {});
    resolveCancelled();
  };
  signal?.addEventListener('abort', cancel, { once: true });

  const schedule = (buffer, silent = false) => {
    const clip = scheduleAudioBuffer(context, buffer, {
      destination, earliestStart: endAt, pauseBeforeMs: started ? 0 : pauseBeforeMs,
    });
    active.add(clip);
    void clip.done.then(() => active.delete(clip));
    endAt = clip.endAt;
    started = true;
    onSchedule(silent ? null : buffer, clip);
  };
  const flush = () => {
    if (byteLength < BYTES_PER_SAMPLE) return;
    const { buffer, remainder } = decodePcm(context, chunks, byteLength, sampleRate);
    chunks.length = 0;
    byteLength = remainder.length;
    if (byteLength) chunks.push(remainder);
    schedule(buffer);
  };

  try {
    if (signal?.aborted) return;
    if (context.state !== 'running') await Promise.race([context.resume(), cancelled]);
    while (!signal?.aborted) {
      const { value, done } = await reader.read();
      if (done || signal?.aborted) break;
      const chunk = decodeChunk(value);
      if (!chunk.length) continue;
      chunks.push(chunk);
      byteLength += chunk.length;
      const stillPlaying = started && endAt > context.currentTime;
      if (stillPlaying || byteLength >= startBytes) flush();
    }
    if (signal?.aborted) return;
    flush();
    const pauseRemaining = endAt + pauseSeconds(pauseAfterMs) - Math.max(endAt, context.currentTime);
    if (started && pauseRemaining > 0) {
      const frames = Math.max(1, Math.round(pauseRemaining * context.sampleRate));
      schedule(context.createBuffer(1, frames, context.sampleRate), true);
    }
    await Promise.all([...active].map(clip => clip.done));
  } finally {
    signal?.removeEventListener('abort', cancel);
    for (const clip of active) clip.cancel();
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
