import { describe, expect, it } from 'vitest';
import {
  analyzeRequest,
  collectRequirements,
  estimatePromptTokens,
  maxOutputTokens,
} from './analyzer.js';

const text = (content: string) => ({
  messages: [{ role: 'user', content }],
});

const analyze = (
  content: string,
  hint?: Parameters<typeof analyzeRequest>[0]['hint'],
) =>
  analyzeRequest({
    body: text(content),
    endpoint: 'chat',
    stream: false,
    hint,
  });

describe('task analyzer', () => {
  it('lets a hint choose the task while text rules disagree', () => {
    expect(analyze('```ts\nconst value = 1;\n```', 'reasoning')).toEqual({
      task: 'reasoning',
      requiredCapabilities: ['chat'],
      estimatedPromptTokens: expect.any(Number),
      confidence: 1,
      source: 'hint',
    });
  });

  it('collects every payload requirement even when a hint is supplied', () => {
    const result = analyzeRequest({
      body: {
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image_url',
                image_url: { url: 'https://example.test/image' },
              },
              { type: 'text', text: 'describe this' },
            ],
          },
        ],
        tools: [{ type: 'function', function: { name: 'lookup' } }],
        response_format: { type: 'json_schema', json_schema: {} },
      },
      endpoint: 'chat',
      stream: true,
      hint: 'chat',
    });
    expect(result.task).toBe('chat');
    expect(result.source).toBe('hint');
    expect(result.requiredCapabilities).toEqual([
      'chat',
      'vision',
      'tools',
      'json_mode',
      'streaming',
    ]);
  });

  it.each([
    ['embedding', { input: ['a'] }, false, ['embedding']],
    ['completion', { prompt: 'hi' }, false, ['completion']],
    ['chat', { messages: [] }, true, ['chat', 'streaming']],
    [
      'chat',
      { response_format: { type: 'json_object' } },
      false,
      ['chat', 'json_mode'],
    ],
    [
      'chat',
      {
        messages: [
          { role: 'user', content: [{ type: 'input_image', image_url: 'x' }] },
        ],
      },
      false,
      ['chat', 'vision'],
    ],
  ] as const)(
    'collects %s requirements from the endpoint and payload',
    (endpoint, body, stream, expected) => {
      expect(collectRequirements(body, endpoint, stream)).toEqual(expected);
    },
  );

  it.each([
    ['please fix this bug', 'code'],
    ['use python for this', 'code'],
    ['write a function that sorts a list', 'code'],
    ['prove this theorem', 'reasoning'],
    ['solve the equation step by step', 'reasoning'],
    ['extract the name field', 'extraction'],
    ['parse this payload', 'extraction'],
    ['return JSON with fields name and age', 'extraction'],
    [`${'x'.repeat(800)} summarize this article`, 'summarization'],
  ])('classifies %s as %s with rule confidence', (content, task) => {
    expect(analyze(content)).toMatchObject({
      task,
      confidence: 0.8,
      source: 'rule',
    });
  });

  it('applies rule order so code signals win over reasoning signals', () => {
    expect(analyze('write a function and then prove it works')).toMatchObject({
      task: 'code',
      source: 'rule',
    });
  });

  it('classifies a conversation by its latest user message', () => {
    const body = {
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Write a Python function to reverse a list.' },
        { role: 'assistant', content: '```python\ndef rev(xs): ...\n```' },
        { role: 'user', content: 'Prove step by step that 1 + 3 = 2².' },
      ],
    };
    expect(
      analyzeRequest({ body, endpoint: 'chat', stream: false }),
    ).toMatchObject({ task: 'reasoning', source: 'rule' });
    body.messages.push(
      { role: 'assistant', content: 'Here is a proof.' },
      { role: 'user', content: 'Why is the sky blue?' },
    );
    const analysis = analyzeRequest({ body, endpoint: 'chat', stream: false });
    expect(analysis).toMatchObject({ task: 'chat', source: 'default' });
    // The size estimate still counts the whole conversation.
    expect(analysis.estimatedPromptTokens).toBe(estimatePromptTokens(body));
  });

  it('reports the text that set the task', () => {
    expect(analyze('Write a Python function to add two numbers')).toMatchObject(
      { task: 'code', signal: 'python' },
    );
    expect(analyze('Prove that 2 is prime')).toMatchObject({
      task: 'reasoning',
      signal: 'prove',
    });
    expect(analyze('Hello there')).not.toHaveProperty('signal');
  });

  it('falls back to chat when nothing matches', () => {
    expect(analyze('Hello there')).toMatchObject({
      task: 'chat',
      confidence: 0.1,
      source: 'default',
    });
  });

  it('bounds rule matching to the configured character window', () => {
    expect(analyze(`${'a'.repeat(20000)} \`\`\``)).toMatchObject({
      task: 'chat',
      source: 'default',
    });
  });

  it('never fails on malformed or hostile bodies', () => {
    const hostile = {
      get messages(): never {
        throw new Error('unreadable body');
      },
    };
    expect(
      analyzeRequest({ body: hostile, endpoint: 'chat', stream: true }),
    ).toMatchObject({
      task: 'chat',
      requiredCapabilities: ['chat', 'streaming'],
      estimatedPromptTokens: 0,
      source: 'default',
    });
    expect(
      analyzeRequest({
        body: hostile,
        endpoint: 'chat',
        stream: true,
        hint: 'vision',
      }),
    ).toMatchObject({
      task: 'vision',
      requiredCapabilities: ['chat', 'streaming'],
      estimatedPromptTokens: 0,
      source: 'hint',
    });
    expect(
      analyzeRequest({ body: null, endpoint: 'chat', stream: false }),
    ).toMatchObject({
      task: 'chat',
      requiredCapabilities: ['chat'],
      source: 'default',
    });
  });
});

describe('token estimates', () => {
  it('rounds character-based estimates up', () => {
    expect(estimatePromptTokens(text('abcdefghij'))).toBe(3);
  });

  it('includes text parts, prompt and input but not images', () => {
    expect(
      estimatePromptTokens({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image_url', image_url: { url: 'https://example.test' } },
              { type: 'text', text: 'abcd' },
            ],
          },
        ],
      }),
    ).toBe(1);
    expect(estimatePromptTokens({ prompt: 'abcd', input: ['efgh'] })).toBe(3);
  });

  it('reads the output budget from max_completion_tokens or max_tokens', () => {
    expect(maxOutputTokens({ max_tokens: 32.9 })).toBe(32);
    expect(maxOutputTokens({ max_completion_tokens: 16, max_tokens: 8 })).toBe(
      16,
    );
    expect(maxOutputTokens({ max_tokens: -1 })).toBe(0);
    expect(maxOutputTokens(undefined)).toBe(0);
  });
});
