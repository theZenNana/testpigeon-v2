// Claude Opus 5.5 as the model of a PlaywrightAgent, through the SDK's createOpenAIClient option: the client it returns has only
// chat.completions.create, which asks opusCompletion (./haiku.ts) and never the network. Non-stream chat completions only:
// a stream, the Responses API or another model fails, with no fallback. The SDK's own OpenAI instance is never used.
import { maybeText, noCache } from '../console/rattle-supervise.ts';
import { callOp } from '../console/rattle-transport.ts';
import { operations } from '../rattle/rules/08-supervise/supervise_wire/ts/codec.ts';
import { type Message, opusCompletion } from './haiku.ts';

const OPUS_STEP = noCache(operations.opus_step);

export const OPUS = 'claude-opus-5-5';

type Complete = (request: Record<string, unknown>, signal: AbortSignal) => Promise<Message>;

/** createOpenAIClient for a PlaywrightAgent: each chat completion on claude-opus-5-5 is answered by `complete`, without usage it does not know. */
export function opusClient(complete: Complete = opusCompletion) {
  const create = async (body: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
    const { model, stream, ...request } = body;
    const signal = options?.signal;
    const step = (has_calls: boolean | null) =>
      callOp(OPUS_STEP, { model: maybeText(model), is_stream: Boolean(stream), has_signal: Boolean(signal), has_calls });
    const begun = step(null);
    if (begun === 'OtherModel') throw new Error(`opusClient answers ${OPUS} only, not ${typeof model === 'string' ? model : typeof model}`);
    if (begun === 'Stream') throw new Error('opusClient answers chat completions non-stream only');
    if (begun !== 'Ask' || !signal) throw new Error('opusClient needs the request signal');
    signal.throwIfAborted();
    const message = await complete(request, signal);
    signal.throwIfAborted();
    const ended = step(Boolean(message.tool_calls));
    if (ended !== 'Stop' && ended !== 'ToolCalls') throw new Error('opusClient: the completion has no end');
    return {
      object: 'chat.completion',
      model: OPUS,
      choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: ended === 'ToolCalls' ? 'tool_calls' : 'stop', logprobs: null }],
    };
  };
  return async (_openai: unknown, _options: Record<string, unknown>) => ({ chat: { completions: { create } } });
}
