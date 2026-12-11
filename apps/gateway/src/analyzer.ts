import type {
  Capability,
  GatewayRequest,
  Task,
  TaskAnalysis,
} from '@gateway/shared';

const MAX_RULE_CHARS = 20000;
const MAX_MESSAGES = 1024;
const LONG_PROMPT_CHARS = 800;
const CHARS_PER_TOKEN = 4;

const CODE =
  /```|\b(?:typescript|javascript|python|rust|golang|java|c\+\+|c#|sql|bash|node\.js|react)\b|\b(?:write|create|implement|refactor) (?:a |an |the )?(?:function|class|method|script|program)\b|\bfix (?:this|the|a) bug\b|\bdebug(?:ging)?\b|\bstack trace\b|\bunit tests?\b/;
const REASONING =
  /\bprove\b|\bderive\b|\bstep[- ]by[- ]step\b|\btheorem\b|\bequation\b|\bmath(?:ematics|ematical)?\b|[∑∫√≈≠≤≥]/;
const SUMMARIZE = /\bsummari[sz]e\b|\btl;?dr\b|\bsummary\b/;
const EXTRACT =
  /\bextract\b|\bparse\b|\breturn (?:the )?json\b|\bjson\b[\s\S]{0,80}\bfields?\b|\bfields?\b[\s\S]{0,80}\bjson\b/;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function appendPromptPart(parts: string[], value: unknown) {
  if (typeof value === 'string') parts.push(value);
}

/** Bounded character extraction; non-text parts (such as images) contribute no characters. */
function promptText(body: unknown) {
  const root = record(body);
  const parts: string[] = [];
  const messages = Array.isArray(root?.messages) ? root.messages : [];
  for (const item of messages.slice(0, MAX_MESSAGES)) {
    const message = record(item);
    if (!message) continue;
    appendPromptPart(parts, message.content);
    if (Array.isArray(message.content))
      for (const raw of message.content) {
        const part = record(raw);
        if (part?.type === 'text') appendPromptPart(parts, part.text);
      }
    for (const raw of Array.isArray(message.tool_calls)
      ? message.tool_calls
      : [])
      appendPromptPart(parts, record(record(raw)?.function)?.arguments);
    appendPromptPart(parts, record(message.function_call)?.arguments);
  }
  appendPromptPart(parts, root?.prompt);
  if (Array.isArray(root?.prompt))
    for (const value of root.prompt) appendPromptPart(parts, value);
  appendPromptPart(parts, root?.input);
  if (Array.isArray(root?.input))
    for (const value of root.input) appendPromptPart(parts, value);
  return parts.join('\n');
}

/**
 * The text the task rules read: the latest user message when the body has one,
 * so earlier turns (such as a code reply) don't decide what a new question is.
 * Bodies without a user message (prompt, input) fall back to all prompt text.
 */
function taskText(body: unknown, text: string) {
  const messages = record(body)?.messages;
  if (!Array.isArray(messages)) return text;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = record(messages[i]);
    if (message?.role !== 'user') continue;
    const parts: string[] = [];
    appendPromptPart(parts, message.content);
    if (Array.isArray(message.content))
      for (const raw of message.content) {
        const part = record(raw);
        if (part?.type === 'text') appendPromptPart(parts, part.text);
      }
    return parts.join('\n');
  }
  return text;
}

export function estimatePromptTokens(body: unknown) {
  return Math.ceil(promptText(body).length / CHARS_PER_TOKEN);
}

function endpointCapability(endpoint: GatewayRequest['endpoint']) {
  return endpoint === 'embedding'
    ? ('embedding' as const)
    : endpoint === 'completion'
      ? ('completion' as const)
      : ('chat' as const);
}

/** Endpoint and payload signals are collected independently of task classification. */
export function collectRequirements(
  body: unknown,
  endpoint: GatewayRequest['endpoint'],
  stream: boolean,
): Capability[] {
  const root = record(body);
  const requirements: Capability[] = [endpointCapability(endpoint)];
  const messages = Array.isArray(root?.messages) ? root.messages : [];
  const vision = messages.some((item) => {
    const content = record(item)?.content;
    return (
      Array.isArray(content) &&
      content.some((raw) =>
        ['image_url', 'input_image', 'image'].includes(
          String(record(raw)?.type),
        ),
      )
    );
  });
  if (vision) requirements.push('vision');
  if (Array.isArray(root?.tools) && root.tools.length > 0)
    requirements.push('tools');
  const format = record(root?.response_format)?.type;
  if (format === 'json_object' || format === 'json_schema')
    requirements.push('json_mode');
  if (stream) requirements.push('streaming');
  return requirements;
}

/** The task the rules give the text, with the text that matched. */
function classify(text: string): { task: Task; signal: string } | undefined {
  const bounded = text.slice(0, MAX_RULE_CHARS).toLowerCase();
  if (!bounded) return undefined;
  const rules: Array<[Task, RegExp, boolean]> = [
    ['code', CODE, true],
    ['reasoning', REASONING, true],
    ['summarization', SUMMARIZE, bounded.length >= LONG_PROMPT_CHARS],
    ['extraction', EXTRACT, true],
  ];
  for (const [task, rule, applies] of rules) {
    const match = applies ? rule.exec(bounded) : null;
    if (match) return { task, signal: match[0].trim().slice(0, 40) };
  }
  return undefined;
}

/**
 * Hints set the task only. Required capabilities always come from the endpoint
 * and payload, so a hint can never relax a requirement.
 */
export function analyzeRequest(input: {
  body: unknown;
  endpoint: GatewayRequest['endpoint'];
  stream: boolean;
  hint?: Task;
}): TaskAnalysis {
  if (input.hint)
    try {
      return {
        task: input.hint,
        requiredCapabilities: collectRequirements(
          input.body,
          input.endpoint,
          input.stream,
        ),
        estimatedPromptTokens: estimatePromptTokens(input.body),
        confidence: 1,
        source: 'hint',
      };
    } catch {
      return {
        task: input.hint,
        requiredCapabilities: [
          endpointCapability(input.endpoint),
          ...(input.stream ? (['streaming'] as const) : []),
        ],
        estimatedPromptTokens: 0,
        confidence: 1,
        source: 'hint',
      };
    }
  try {
    const text = promptText(input.body);
    const match = classify(taskText(input.body, text));
    const task = match?.task;
    return {
      task: task ?? 'chat',
      ...(match && { signal: match.signal }),
      requiredCapabilities: collectRequirements(
        input.body,
        input.endpoint,
        input.stream,
      ),
      estimatedPromptTokens: Math.ceil(text.length / CHARS_PER_TOKEN),
      confidence: task ? 0.8 : 0.1,
      source: task ? 'rule' : 'default',
    };
  } catch {
    return {
      task: 'chat',
      requiredCapabilities: [
        endpointCapability(input.endpoint),
        ...(input.stream ? (['streaming'] as const) : []),
      ],
      estimatedPromptTokens: 0,
      confidence: 0.1,
      source: 'default',
    };
  }
}

export function maxOutputTokens(body: unknown): number {
  const root = record(body);
  const value = root?.max_completion_tokens ?? root?.max_tokens;
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}
