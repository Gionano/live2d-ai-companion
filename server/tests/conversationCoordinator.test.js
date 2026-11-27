import test from 'node:test';
import assert from 'node:assert/strict';
import { generateConversationReply } from '../conversationCoordinator.js';

const collect = async stream => {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
};

async function nextSentence(stream) {
  for (;;) {
    const { value: event, done } = await stream.next();
    assert.equal(done, false, 'Expected a spoken sentence before the stream closed');
    if (event.type === 'sentence') return event;
  }
}

function fakeRegistry(response) {
  const requests = [];
  return {
    requests,
    getSlotStatus: () => ({ available: true }),
    getTts: () => ({ params: {} }),
    getLlm: role => ({ async *stream(request) {
      requests.push({ role, ...request });
      assert.equal(role, 'llm');
      if (typeof response === 'function') {
        yield* response();
      } else {
        yield { type: 'text', delta: JSON.stringify(response) };
      }
    } }),
  };
}

test('a reply streams all its sentences into one part even with a configured surface model', async () => {
  const registry = fakeRegistry({
    segments: [
      { register: 'casual', emotion: 'netral', text: 'Kamu sudah kerja lama.' },
      { register: 'intimate', emotion: 'sayang', speechEmotion: 'compassionate', text: 'Istirahat dulu, sayang.' },
    ],
    reflectionRequest: 'Find a helpful next step.',
  });
  const events = await collect(generateConversationReply([], 'Aku capek.', null, {
    registry, memory: null, partIdPrefix: 'turn:',
    guidance: { hint: 'Give the user space.' },
  }));
  assert.deepEqual(registry.requests.map(request => request.role), ['llm']);
  assert.match(registry.requests[0].messages[0].content, /Give the user space/);
  assert.deepEqual(registry.requests[0].messages.at(-1), { role: 'user', content: 'Aku capek.' });
  const boundaries = events.filter(event => event.type === 'reply_part' && event.status !== 'delta');
  assert.deepEqual(boundaries.map(event => [event.partId, event.status]), [['turn:deep', 'start'], ['turn:deep', 'done']]);
  const reply = 'Kamu sudah kerja lama. Istirahat dulu, sayang.';
  assert.equal(boundaries.at(-1).text, reply);
  assert.equal(events.filter(event => event.type === 'delta').map(event => event.text).join(''), reply);
  const spoken = events.filter(event => event.type === 'sentence');
  assert.deepEqual(spoken.map(event => [event.text, event.register, event.emotion]), [
    ['Kamu sudah kerja lama.', 'casual', 'netral'],
    ['Istirahat dulu, sayang.', 'intimate', 'sayang'],
  ]);
  assert.equal(spoken[1].speechEmotion, 'compassionate');
  assert.ok(spoken.every(Object.isFrozen));
  assert.equal(spoken[1].pauseAfterMs, 200);
  assert.deepEqual(events.at(-1), { type: 'conversation_done', text: reply, emotion: 'sayang',
    reflectionRequest: 'Find a helpful next step.' });
});

test('the first sentence is available for synthesis while the rest of the reply is still generating', async () => {
  let finish;
  const tail = new Promise(resolve => { finish = resolve; });
  const registry = fakeRegistry(async function* () {
    yield { type: 'text', delta: '{"segments":[{"emotion":"netral","text":"Aku dengar. ' };
    await tail;
    yield { type: 'text', delta: 'Ceritakan saja."}]}' };
  });
  const stream = generateConversationReply([], 'Halo.', null, { registry, memory: null });
  const first = await nextSentence(stream);
  assert.equal(first.text, 'Aku dengar.');
  finish();
  const events = await collect(stream);
  assert.equal(events.at(-1).text, 'Aku dengar. Ceritakan saja.');
});

test('a partial reply closes its bubble and propagates model failure', async () => {
  const registry = fakeRegistry(async function* () {
    yield { type: 'text', delta: '{"segments":[{"text":"Aku dengar."}]}' };
    throw new Error('Provider closed the stream');
  });
  const events = [];
  await assert.rejects(async () => {
    for await (const event of generateConversationReply([], 'Halo.', null, { registry, memory: null })) events.push(event);
  }, /Provider closed the stream/);
  assert.equal(events.at(-1).type, 'reply_part');
  assert.equal(events.at(-1).status, 'done');
  assert.equal(events.at(-1).partial, true);
});

test('an empty model response fails the turn', async () => {
  const registry = fakeRegistry({ segments: [] });
  await assert.rejects(collect(generateConversationReply([], 'Halo.', null, { registry, memory: null })),
    error => error.code === 'EMPTY_REPLY');
});

test('cancellation rejects late content without a completion event', async () => {
  let finish;
  const tail = new Promise(resolve => { finish = resolve; });
  const registry = fakeRegistry(async function* () {
    yield { type: 'text', delta: '{"segments":[{"text":"Aku dengar. ' };
    await tail;
    yield { type: 'text', delta: 'Balasan terlambat."}]}' };
  });
  const abort = new AbortController();
  const stream = generateConversationReply([], 'Halo.', null, { registry, memory: null, signal: abort.signal });
  await nextSentence(stream);
  const pending = stream.next();
  abort.abort();
  finish();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal((await stream.next()).done, true);
});
