// Claude Opus 5.5 as the model of a PlaywrightAgent, through the SDK's createOpenAIClient option: the client it returns has only
// chat.completions.create, which asks opusCompletion (./haiku.ts) and never the network. Non-stream chat completions only:
// a stream, the Responses API or another model fails, with no fallback. The SDK's own OpenAI instance is never used.
import { type Message, opusCompletion } from './haiku.ts';

export const OPUS = 'claude-opus-5-5';

type Complete = (request: Record<string, unknown>, signal: AbortSignal) => Promise<Message>;

/** createOpenAIClient for a PlaywrightAgent: each chat completion on claude-opus-5-5 is answered by `complete`, without usage it does not know. */
export function opusClient(complete: Complete = opusCompletion) {
  const create = async (body: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
    const { model, stream, ...request } = body;
    if (model !== OPUS) throw new Error(`opusClient answers ${OPUS} only, not ${String(model)}`);
    if (stream) throw new Error('opusClient answers chat completions non-stream only');
    const signal = options?.signal;
    if (!signal) throw new Error('opusClient needs the request signal');
    signal.throwIfAborted();
    const message = await complete(request, signal);
    signal.throwIfAborted();
    return {
      object: 'chat.completion',
      model: OPUS,
      choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: message.tool_calls ? 'tool_calls' : 'stop', logprobs: null }],
    };
  };
  return async (_openai: unknown, _options: Record<string, unknown>) => ({ chat: { completions: { create } } });
}
