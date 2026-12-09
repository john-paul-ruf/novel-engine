import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IDatabaseService } from '@domain/interfaces';
import type { StreamEvent } from '@domain/types';
import { LlamaServerClient } from './LlamaServerClient';
import { rawStreamResponse, sseBody } from '../../test/fixtures/ollama-responses';
import { cleanupTempDirs, makeTempDir } from '../../test/tempDir';

const BASE_URL = 'http://llama.test:8080';

type Json = Record<string, unknown>;

function contentDelta(content: string): Json {
  return { choices: [{ index: 0, delta: { content } }] };
}

function toolCallDelta(index: number, name: string | undefined, argsFragment: string): Json {
  return {
    choices: [
      { index: 0, delta: { tool_calls: [{ index, ...(name ? { function: { name, arguments: argsFragment } } : { function: { arguments: argsFragment } }) }] } },
    ],
  };
}

function finishChunk(usage?: { prompt: number; completion: number }): Json {
  return {
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    ...(usage ? { usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion } } : {}),
  };
}

let booksDir: string;
let events: StreamEvent[];
let client: LlamaServerClient;
let fetchCalls: { url: string; init?: RequestInit }[];

function stubFetch(chatQueue: (() => Response | Promise<Response>)[], props?: Json): void {
  fetchCalls = [];
  vi.stubGlobal('fetch', (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    fetchCalls.push({ url, init });
    if (props && url.includes('/props')) {
      return new Response(JSON.stringify(props), { status: 200 });
    }
    if (url.endsWith('/v1/chat/completions')) {
      const next = chatQueue.shift();
      if (!next) throw new Error('no scripted chat response left');
      return next();
    }
    throw new Error(`unexpected URL ${url}`);
  }) as typeof fetch);
}

function send(overrides: Partial<Parameters<LlamaServerClient['sendMessage']>[0]> = {}): Promise<void> {
  return client.sendMessage({
    model: 'qwen2.5-32b',
    systemPrompt: 'You are Verity.',
    messages: [{ role: 'user', content: 'Write the scene.' }],
    maxTokens: 4096,
    conversationId: 'conv-1',
    bookSlug: 'my-book',
    onEvent: (e) => events.push(e),
    ...overrides,
  });
}

function chatBody(index = 0): Record<string, unknown> {
  const call = fetchCalls.filter((c) => c.url.endsWith('/v1/chat/completions'))[index];
  return JSON.parse(String(call.init?.body)) as Record<string, unknown>;
}

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  booksDir = await makeTempDir();
  await mkdir(path.join(booksDir, 'my-book'), { recursive: true });
  client = new LlamaServerClient(booksDir, { persistStreamEventBatch: vi.fn() } as unknown as IDatabaseService, BASE_URL);
  events = [];
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await cleanupTempDirs();
  vi.restoreAllMocks();
});

describe('single-turn streaming', () => {
  it('parses SSE content deltas and reports server-provided usage', async () => {
    stubFetch([
      () => rawStreamResponse([sseBody([contentDelta('Hello '), contentDelta('world.'), finishChunk({ prompt: 150, completion: 42 })])]),
    ]);

    await send();

    expect(events.map((e) => e.type)).toEqual(['blockStart', 'textDelta', 'textDelta', 'blockEnd', 'done']);
    expect(events.at(-1)).toMatchObject({ inputTokens: 150, outputTokens: 42, filesTouched: {} });

    const body = chatBody();
    expect(body.model).toBe('qwen2.5-32b');
    expect(body.stream).toBe(true);
    expect(body.max_tokens).toBe(4096);
    expect((body.tools as unknown[]).length).toBe(6);
    expect((body.messages as Json[])[0]).toEqual({ role: 'system', content: 'You are Verity.' });
  });

  it('estimates tokens when the server sends no usage', async () => {
    stubFetch([() => rawStreamResponse([sseBody([contentDelta('word '.repeat(80)), finishChunk()])])]);

    await send();

    const done = events.at(-1);
    expect(done?.type).toBe('done');
    if (done?.type === 'done') {
      expect(done.outputTokens).toBe(100); // 400 chars / 4
      expect(done.inputTokens).toBeGreaterThan(0);
    }
  });

  it('translates <think> tags into thinking blocks even when split across chunks', async () => {
    const full = sseBody([
      contentDelta('<thi'),
      contentDelta('nk>plan the scene</th'),
      contentDelta('ink>The scene begins.'),
      finishChunk(),
    ]);
    stubFetch([() => rawStreamResponse([full])]);

    await send();

    const types = events.map((e) => e.type);
    expect(types).toEqual([
      'blockStart', // thinking
      'progressStage',
      'thinkingDelta', // partial-tag buffering coalesces the fragments
      'blockEnd',
      'thinkingSummary',
      'blockStart', // text
      'textDelta',
      'blockEnd',
      'done',
    ]);
    const thinking = events.filter((e) => e.type === 'thinkingDelta').map((e) => e.text).join('');
    expect(thinking).toBe('plan the scene');
    expect(events.filter((e) => e.type === 'textDelta').map((e) => e.text).join('')).toBe('The scene begins.');
  });

  it('reassembles SSE lines split across network chunks', async () => {
    const line = `data: ${JSON.stringify(contentDelta('split payload'))}\n`;
    stubFetch([
      () => rawStreamResponse([line.slice(0, 18), line.slice(18), sseBody([finishChunk()])]),
    ]);

    await send();

    expect(events.filter((e) => e.type === 'textDelta').map((e) => e.text)).toEqual(['split payload']);
  });
});

describe('tool-call loop', () => {
  it('accumulates streamed tool-call fragments, executes them, and threads OpenAI-format results', async () => {
    const args = JSON.stringify({ file_path: 'source/scene.md', content: 'Scene prose.' });
    stubFetch([
      () =>
        rawStreamResponse([
          sseBody([
            toolCallDelta(0, 'Write', args.slice(0, 20)),
            toolCallDelta(0, undefined, args.slice(20)),
            finishChunk(),
          ]),
        ]),
      () => rawStreamResponse([sseBody([contentDelta('Scene written.'), finishChunk({ prompt: 10, completion: 5 })])]),
    ]);

    await send();

    // Real file written through ToolExecutor
    expect(await readFile(path.join(booksDir, 'my-book', 'source/scene.md'), 'utf-8')).toBe('Scene prose.');

    expect(events.find((e) => e.type === 'filesChanged')).toMatchObject({ paths: ['source/scene.md'] });
    expect(events.at(-1)).toMatchObject({ type: 'done', filesTouched: { 'source/scene.md': 1 }, isMaxTurns: false });

    // Second request: assistant tool_calls entry with stringified args + tool result with matching id
    const second = chatBody(1);
    const messages = second.messages as { role: string; content: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[]; tool_call_id?: string }[];
    const assistant = messages.find((m) => m.role === 'assistant' && m.tool_calls);
    expect(assistant?.tool_calls?.[0].function.name).toBe('Write');
    expect(JSON.parse(assistant?.tool_calls?.[0].function.arguments ?? '{}')).toMatchObject({ file_path: 'source/scene.md' });
    const toolMsg = messages.find((m) => m.role === 'tool');
    expect(toolMsg?.tool_call_id).toBe(assistant?.tool_calls?.[0].id);
    expect(toolMsg?.content).toContain('Successfully wrote');
  });

  it('a failed tool keeps the loop alive and surfaces status error', async () => {
    stubFetch([
      () =>
        rawStreamResponse([
          sseBody([toolCallDelta(0, 'Read', JSON.stringify({ file_path: 'missing.md' })), finishChunk()]),
        ]),
      () => rawStreamResponse([sseBody([contentDelta('Recovered.'), finishChunk()])]),
    ]);

    await send();

    const completions = events.filter((e) => e.type === 'toolUse' && e.tool.status !== 'started');
    expect(completions[0]).toMatchObject({ tool: { toolName: 'Read', status: 'error' } });
    expect(events.at(-1)?.type).toBe('done');
  });

  it('stops at maxTurns while tools keep coming', async () => {
    const toolTurn = () =>
      rawStreamResponse([sseBody([toolCallDelta(0, 'LS', JSON.stringify({ path: '.' })), finishChunk()])]);
    stubFetch([toolTurn, toolTurn, toolTurn]);

    await send({ maxTurns: 2 });

    expect(fetchCalls.filter((c) => c.url.endsWith('/v1/chat/completions')).length).toBe(2);
    expect(events.at(-1)).toMatchObject({ type: 'done', isMaxTurns: true });
  });

  it('budgets the loop against the server n_ctx from /props, not the global ceiling', async () => {
    const toolTurn = () =>
      rawStreamResponse([sseBody([toolCallDelta(0, 'LS', JSON.stringify({ path: '.' })), finishChunk()])]);
    // n_ctx 1,000 → ceiling 980 tokens. The prompt alone is ~2,000 tokens, so the
    // second turn must stop at the ceiling. Against the old 250K budget it would
    // have gone on to request turn 2.
    stubFetch([toolTurn, toolTurn], { default_generation_settings: { n_ctx: 1000 } });

    await send({ messages: [{ role: 'user', content: 'x'.repeat(8000) }], maxTurns: 5 });

    expect(fetchCalls.filter((c) => c.url.endsWith('/v1/chat/completions')).length).toBe(1);
    expect(events.find((e) => e.type === 'status' && e.message.startsWith('Context limit approaching'))).toBeDefined();
    expect(events.at(-1)?.type).toBe('done');
    // Asked for the request's own model (router mode), and only after the first turn.
    const propsCalls = fetchCalls.map((c) => c.url).filter((u) => u.includes('/props'));
    expect(propsCalls).toEqual([`${BASE_URL}/props?model=qwen2.5-32b`]);
    expect(fetchCalls.findIndex((c) => c.url.includes('/props')))
      .toBeGreaterThan(fetchCalls.findIndex((c) => c.url.endsWith('/v1/chat/completions')));
  });

  it('does not look up /props for a single-turn reply', async () => {
    stubFetch([() => rawStreamResponse([sseBody([contentDelta('Done.'), finishChunk()])])], { n_ctx: 1000 });

    await send();

    expect(fetchCalls.some((c) => c.url.includes('/props'))).toBe(false);
  });
});

describe('failures + lifecycle', () => {
  it('HTTP errors become error events and the call resolves', async () => {
    stubFetch([() => new Response('overloaded', { status: 500 })]);

    await send();

    expect(events.at(-1)).toEqual({
      type: 'error',
      message: 'llama-server API error 500: overloaded',
    });
  });

  it('maps ECONNREFUSED to the not-reachable message', async () => {
    stubFetch([
      () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:8080');
      },
    ]);

    await send();

    expect(events.at(-1)).toMatchObject({
      type: 'error',
      message: expect.stringContaining('llama-server not reachable'),
    });
  });

  it('abort resolves gracefully with done and clears tracking', async () => {
    stubFetch([
      () =>
        new Promise<Response>((_resolve, reject) => {
          setTimeout(() => {
            client.abortStream('conv-1');
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, 20);
        }),
    ]);

    await send();

    expect(events.at(-1)).toMatchObject({ type: 'done', inputTokens: 0, outputTokens: 0 });
    expect(client.hasActiveProcesses()).toBe(false);
  });
});

describe('availability + base URL', () => {
  it('isAvailable prefers /health, falls back to /v1/models, and caches', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/health')) throw new Error('no health endpoint');
      if (url.endsWith('/v1/models')) return new Response('{}', { status: 200 });
      throw new Error('unexpected');
    }) as typeof fetch);

    expect(await client.isAvailable()).toBe(true);
    expect(urls).toEqual([`${BASE_URL}/health`, `${BASE_URL}/v1/models`]);

    expect(await client.isAvailable()).toBe(true); // cached — no new calls
    expect(urls.length).toBe(2);

    client.invalidateAvailabilityCache();
    vi.stubGlobal('fetch', (async () => {
      throw new Error('down');
    }) as typeof fetch);
    expect(await client.isAvailable()).toBe(false);
  });

  it('reads per-slot n_ctx from /props, caches it, and re-reads after a base URL change', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/props')) {
        return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 131072 } }), { status: 200 });
      }
      throw new Error('unexpected');
    }) as typeof fetch);

    expect(await client.getServerContextWindow()).toBe(131072);
    expect(await client.getServerContextWindow()).toBe(131072); // cached
    expect(urls).toEqual([`${BASE_URL}/props`]);

    client.setBaseUrl('http://other:8080');
    expect(await client.getServerContextWindow()).toBe(131072);
    expect(urls).toEqual([`${BASE_URL}/props`, 'http://other:8080/props']);
  });

  it('in router mode, asks for the model\'s own props and caches per model', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      // Router: bare /props reports n_ctx 0; per-model props report the slot size.
      if (url === `${BASE_URL}/props`) {
        return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 0 } }), { status: 200 });
      }
      if (url === `${BASE_URL}/props?model=gemma4-12b`) {
        return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 32768 } }), { status: 200 });
      }
      if (url === `${BASE_URL}/props?model=org%2Fbig%20model`) {
        return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 262144 } }), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch);

    expect(await client.getServerContextWindow()).toBeUndefined(); // 0 = not reported
    expect(await client.getServerContextWindow('gemma4-12b')).toBe(32768);
    expect(await client.getServerContextWindow('org/big model')).toBe(262144);
    expect(await client.getServerContextWindow('gemma4-12b')).toBe(32768); // cached
    expect(urls.length).toBe(3);
  });

  it('falls back to the bare /props when the server rejects ?model=', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('?model=')) return new Response('bad request', { status: 400 });
      return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 65536 } }), { status: 200 });
    }) as typeof fetch);

    expect(await client.getServerContextWindow('only-model')).toBe(65536);
    expect(urls).toEqual([`${BASE_URL}/props?model=only-model`, `${BASE_URL}/props`]);
  });

  it('does not cache "not reported", so a later answer is picked up', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', (async () => { calls++; return new Response('not found', { status: 404 }); }) as typeof fetch);
    expect(await client.getServerContextWindow()).toBeUndefined();
    expect(await client.getServerContextWindow()).toBeUndefined();
    expect(calls).toBe(2);
  });

  it('in router mode, a transient error on ?model= is retried rather than cached as the bare 0', async () => {
    let modelCalls = 0;
    vi.stubGlobal('fetch', (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('?model=')) {
        modelCalls++;
        return modelCalls === 1
          ? new Response('busy', { status: 503 })
          : new Response(JSON.stringify({ default_generation_settings: { n_ctx: 32768 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 0 } }), { status: 200 });
    }) as typeof fetch);

    expect(await client.getServerContextWindow('m')).toBeUndefined();
    expect(await client.getServerContextWindow('m')).toBe(32768);
  });

  it('falls back to the bare /props when ?model= answers with something that is not JSON', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('?model=')) return new Response('<html>proxy</html>', { status: 200 });
      return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 65536 } }), { status: 200 });
    }) as typeof fetch);

    expect(await client.getServerContextWindow('m')).toBe(65536);
    expect(urls).toEqual([`${BASE_URL}/props?model=m`, `${BASE_URL}/props`]);
  });

  it('stops waiting on /props when the caller aborts', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', ((input: string | URL | Request, init?: RequestInit) => {
      urls.push(String(input));
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }) as typeof fetch);
    const controller = new AbortController();

    const pending = client.getServerContextWindow('m', controller.signal);
    controller.abort();

    expect(await pending).toBeUndefined();
    expect(urls).toEqual([`${BASE_URL}/props?model=m`]); // did not go on to the bare /props
  });

  it('does not cache a network failure, so the next call retries', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch);
    expect(await client.getServerContextWindow()).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();

    vi.stubGlobal('fetch', (async () =>
      new Response(JSON.stringify({ n_ctx: 16384 }), { status: 200 })) as typeof fetch);
    expect(await client.getServerContextWindow()).toBe(16384); // top-level n_ctx fallback
    warn.mockRestore();
  });

  it('discovery: a single-model server\'s n_ctx applies to every listed model', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', (async (input: string | URL | Request) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 131072 } }), { status: 200 });
    }) as typeof fetch);

    const windows = await client.getDiscoveryContextWindows([{ id: 'only-model' }]);

    expect([...windows]).toEqual([['only-model', 131072]]);
    expect(urls).toEqual([`${BASE_URL}/props`]);
  });

  it('discovery: in router mode only loaded models are asked about', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url === `${BASE_URL}/props?model=loaded-a`) {
        return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 32768 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 0 } }), { status: 200 });
    }) as typeof fetch);

    const windows = await client.getDiscoveryContextWindows([
      { id: 'loaded-a', status: 'loaded' },
      { id: 'cold-b', status: 'unloaded' },
      { id: 'no-status-c' },
    ]);

    expect([...windows]).toEqual([['loaded-a', 32768]]);
    expect(urls.some((u) => u.includes('cold-b') || u.includes('no-status-c'))).toBe(false);
  });

  it('normalizes base URLs', () => {
    expect(client.getBaseUrl()).toBe(BASE_URL);
    client.setBaseUrl('bare-host:8081');
    expect(client.getBaseUrl()).toBe('http://bare-host:8081');
  });
});
