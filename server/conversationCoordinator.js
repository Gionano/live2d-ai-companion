import { getProviderRegistry } from './providers/registry.js';
import { generateReplyStream, trimConversationHistory } from './llmChat.js';
import { memoryManager } from './memoryManager.js';
import { recallConversation } from './conversationMemory.js';
import { normalizeSpeechRegister } from './speechEmotionPrompt.js';

const REPLY_PROMPT = `Respond to the actual conversation with one natural answer.
Use one natural spoken sentence per segment where possible. Vary tone with meaning, without forcing changes.
Private guidance is conversation direction, never user memory.
If useful guidance is needed after this reply finishes, append reflectionRequest as a concise practical goal, at most 500 characters. Do not write an inner monologue or private analysis.`;

function replyGuidance(value) {
  if (typeof value === 'string') return { hint: value.slice(0, 1600) };
  if (!value || typeof value !== 'object') return {};
  return {
    ...(typeof value.hint === 'string' && { hint: value.hint.slice(0, 1600) }),
    ...(typeof value.plan === 'string' && { plan: value.plan.slice(0, 2400) }),
    ...(Array.isArray(value.plan) && { plan: value.plan.filter(item => typeof item === 'string')
      .slice(0, 8).map(item => item.slice(0, 300)) }),
  };
}

export async function* generateConversationReply(history, userMessage, visionDescription,
  { registry = getProviderRegistry(), signal, guidance, partIdPrefix = '',
    internalInstruction, memory = memoryManager, memoryBundle } = {}) {
  signal?.throwIfAborted();
  const recall = await recallConversation(memory, userMessage, trimConversationHistory(history),
    { signal, bundle: memoryBundle });
  signal?.throwIfAborted();
  const selectedGuidance = typeof guidance === 'function' ? await guidance() : guidance;
  signal?.throwIfAborted();
  const instruction = [REPLY_PROMPT, `Private direction (context): ${JSON.stringify(replyGuidance(selectedGuidance))}`,
    typeof internalInstruction === 'string' ? internalInstruction : '',
  ].filter(Boolean).join('\n\n');

  // Keep the existing stage identifier for streaming WebSocket clients.
  const stage = 'deep';
  const partId = `${partIdPrefix}${stage}`;
  let text = '';
  let currentEmotion = 'netral';
  let spokenEmotion = currentEmotion;
  let sentenceIndex = 0;
  let reflectionRequest;
  let failure;
  try {
    for await (const event of generateReplyStream(history, userMessage, visionDescription,
      { registry, signal, memory, memoryBundle: recall, internalInstruction: instruction })) {
      signal?.throwIfAborted();
      if (event.type === 'reply_metadata') {
        if (event.reflectionRequest) reflectionRequest = event.reflectionRequest;
      } else if (event.type === 'emotion') {
        currentEmotion = event.emotion;
        yield event;
      } else if (event.type === 'delta' && event.text) {
        if (!text) yield { type: 'reply_part', stage, partId, status: 'start', text: '' };
        text += event.text;
        yield { type: 'reply_part', stage, partId, status: 'delta', text: event.text };
        yield { ...event, stage, partId };
      } else if (event.type === 'sentence') {
        spokenEmotion = event.emotion ?? currentEmotion;
        yield Object.freeze({ ...event, stage, partId, emotion: spokenEmotion,
          register: normalizeSpeechRegister(event.register),
          segmentId: `${partId}:${event.segmentId ?? sentenceIndex}`, pauseBeforeMs: event.pauseBeforeMs || 0 });
        sentenceIndex++;
      }
    }
    if (!text.trim()) throw Object.assign(new Error('Reply has no spoken text'), { code: 'EMPTY_REPLY' });
  } catch (error) {
    signal?.throwIfAborted();
    failure = error;
  }
  if (text) yield { type: 'reply_part', stage, partId, status: 'done', text: text.trim(),
    ...(failure && { partial: true }) };
  if (failure) throw failure;
  signal?.throwIfAborted();
  yield { type: 'conversation_done', text: text.trim(), emotion: spokenEmotion,
    ...(reflectionRequest && { reflectionRequest }) };
}
