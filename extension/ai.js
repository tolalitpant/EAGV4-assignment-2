// AI provider helpers: Gemini Flash (SSE streaming) & Ollama (NDJSON streaming)
// with strict JSON Schema validation and 1 automatic retry on validation failure.

const AI_COLORS = ['blue', 'cyan', 'green', 'yellow', 'orange', 'red', 'pink', 'purple', 'grey'];

const AI_DEFAULTS = {
  aiProvider: 'gemini',
  geminiModel: 'gemini-3.5-flash-lite',
  ollamaUrl: 'http://localhost:11434',
  ollamaModel: 'llama3.2'
};

const TAB_GROUP_PLAN_SCHEMA = {
  type: 'object',
  properties: {
    groups: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1 },
          color: { type: 'string', enum: AI_COLORS },
          tabIds: { type: 'array', items: { type: 'integer' }, minItems: 1 }
        },
        required: ['name', 'tabIds'],
        additionalProperties: false
      }
    },
    summary: { type: 'string', minLength: 1 }
  },
  required: ['groups', 'summary'],
  additionalProperties: false
};

function stripJsonFences(text) {
  const trimmed = (text || '').trim();
  const fence = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fence ? fence[1].trim() : trimmed;
}

function validateGroupPlan(data, validTabIds) {
  const errors = [];
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return [`Expected a JSON object, got ${Array.isArray(data) ? 'array' : typeof data}.`];
  }

  const allowedTop = new Set(['groups', 'summary']);
  for (const key of Object.keys(data)) {
    if (!allowedTop.has(key)) errors.push(`Unexpected field '${key}'.`);
  }
  if (!('groups' in data)) errors.push("Missing required field 'groups'.");
  if (!('summary' in data)) errors.push("Missing required field 'summary'.");

  if ('summary' in data) {
    if (typeof data.summary !== 'string' || data.summary.trim().length < 1) {
      errors.push("Field 'summary' must be a non-empty string.");
    }
  }

  if ('groups' in data) {
    if (!Array.isArray(data.groups)) {
      errors.push("Field 'groups' must be an array.");
      return errors;
    }

    const allowedGroup = new Set(['name', 'color', 'tabIds']);
    const validSet = validTabIds ? new Set(validTabIds) : null;
    const seenIds = new Set();

    data.groups.forEach((g, idx) => {
      const prefix = `groups[${idx}]`;
      if (!g || typeof g !== 'object' || Array.isArray(g)) {
        errors.push(`${prefix} must be an object.`);
        return;
      }
      for (const key of Object.keys(g)) {
        if (!allowedGroup.has(key)) errors.push(`${prefix} has unexpected field '${key}'.`);
      }
      if (typeof g.name !== 'string' || g.name.trim().length < 1) {
        errors.push(`${prefix}.name must be a non-empty string.`);
      }
      if ('color' in g && !AI_COLORS.includes(g.color)) {
        errors.push(`${prefix}.color must be one of: ${AI_COLORS.join(', ')}.`);
      }
      if (!Array.isArray(g.tabIds) || g.tabIds.length < 1) {
        errors.push(`${prefix}.tabIds must be a non-empty array of integers.`);
        return;
      }
      g.tabIds.forEach((id, j) => {
        if (!Number.isInteger(id)) {
          errors.push(`${prefix}.tabIds[${j}] must be an integer.`);
          return;
        }
        if (validSet && !validSet.has(id)) {
          errors.push(`${prefix}.tabIds[${j}] (${id}) is not in the open tabs list.`);
        }
        if (seenIds.has(id)) {
          errors.push(`Tab id ${id} is assigned to more than one group.`);
        }
        seenIds.add(id);
      });
    });
  }

  return errors;
}

function buildTabGroupingPrompt(tabs, customRulesText, instruction, topicNames) {
  const simplifiedTabs = tabs.map(t => ({
    id: t.id,
    title: (t.title || '').slice(0, 120),
    url: (t.url || t.pendingUrl || '').slice(0, 220)
  }));

  const parts = [
    'You are Smart Tab Manager, a Chrome extension assistant that organizes browser tabs into concise native tab groups.',
    `Preferred built-in topic names (when they fit): ${topicNames.join(', ')}.`,
    'Rules:',
    '- Only use tab IDs from the provided list.',
    '- Do not put the same tab ID in more than one group.',
    '- Skip tabs that do not clearly belong in a group with others or a clear topic.',
    '- Keep group names short (1-3 words).',
    '- Choose color from: ' + AI_COLORS.join(', ') + '.'
  ];

  if (customRulesText && customRulesText.trim()) {
    parts.push('Custom project rules (higher priority than built-in topics):\n' + customRulesText.trim());
  }
  if (instruction && instruction.trim()) {
    parts.push('User instruction: ' + instruction.trim());
  }

  parts.push('Open unpinned tabs:\n' + JSON.stringify(simplifiedTabs, null, 2));
  parts.push(
    'Respond with ONLY valid raw JSON (no markdown fences, no extra text) matching this schema:\n' +
    JSON.stringify(TAB_GROUP_PLAN_SCHEMA, null, 2)
  );

  return parts.join('\n\n');
}

async function readStreamLines(response, onLine) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim()) onLine(line);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) onLine(buffer);
}

// fetch that turns network failures into a readable message (aborts pass through untouched).
async function fetchOrExplain(url, init, label, hint) {
  try {
    return await fetch(url, init);
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new Error(`Could not reach ${label}. ${hint}`);
  }
}

async function streamGemini({ apiKey, model, messages, onChunk, signal }) {
  if (!apiKey) throw new Error('Gemini API key is missing. Add it in AI settings.');
  const cleanModel = (model || AI_DEFAULTS.geminiModel).trim();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:streamGenerateContent?alt=sse`; // key goes in a header, never in the URL

  const contents = messages.map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }]
  }));

  const payload = {
    contents,
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json'
    }
  };

  const resp = await fetchOrExplain(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(payload),
    signal
  }, 'Gemini', 'Check your internet connection.');

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Gemini HTTP ${resp.status}: ${errText.slice(0, 240)}`);
  }

  let fullText = '';
  let usage = null;

  await readStreamLines(resp, line => {
    if (!line.startsWith('data: ')) return;
    const raw = line.slice(6).trim();
    if (!raw || raw === '[DONE]') return;
    try {
      const data = JSON.parse(raw);
      const parts = data.candidates?.[0]?.content?.parts || [];
      for (const part of parts) {
        if (part.text) {
          fullText += part.text;
          onChunk?.(part.text);
        }
      }
      if (data.usageMetadata) {
        usage = {
          promptTokens: data.usageMetadata.promptTokenCount || 0,
          completionTokens: data.usageMetadata.candidatesTokenCount || 0
        };
      }
    } catch {
      // Ignore malformed SSE keep-alive lines.
    }
  });

  return { text: fullText, usage };
}

async function streamOllama({ baseUrl, model, messages, onChunk, signal }) {
  const cleanBase = (baseUrl || AI_DEFAULTS.ollamaUrl).trim().replace(/\/+$/, '');
  const cleanModel = (model || AI_DEFAULTS.ollamaModel).trim();
  const url = `${cleanBase}/api/chat`;

  const payload = {
    model: cleanModel,
    messages: messages.map(m => ({ role: m.role, content: m.content })),
    stream: true,
    format: 'json',
    options: { temperature: 0.2 }
  };

  const resp = await fetchOrExplain(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal
  }, 'Ollama', 'Is it running? Check the URL in AI settings.');

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    if (resp.status === 403) {
      throw new Error('Ollama rejected this extension (HTTP 403). Restart Ollama with OLLAMA_ORIGINS="chrome-extension://*" and try again.');
    }
    throw new Error(`Ollama HTTP ${resp.status}: ${errText.slice(0, 240)}`);
  }

  let fullText = '';
  let usage = null;

  await readStreamLines(resp, line => {
    try {
      const data = JSON.parse(line);
      const chunk = data.message?.content || '';
      if (chunk) {
        fullText += chunk;
        onChunk?.(chunk);
      }
      if (data.done) {
        usage = {
          promptTokens: data.prompt_eval_count || 0,
          completionTokens: data.eval_count || 0
        };
      }
    } catch {
      // Ignore partial/malformed lines.
    }
  });

  return { text: fullText, usage };
}

async function planTabGroupsWithAI({
  provider,
  apiKey,
  geminiModel,
  ollamaUrl,
  ollamaModel,
  tabs,
  customRules,
  instruction,
  topicNames,
  maxAttempts = 2,
  onEvent,
  signal
}) {
  const validTabIds = tabs.map(t => t.id);
  const messages = [
    { role: 'user', content: buildTabGroupingPrompt(tabs, customRules, instruction, topicNames) }
  ];

  const startedAt = Date.now();
  let firstChunkMs = null;
  let lastErrors = [];
  let lastReply = '';
  const totalUsage = { promptTokens: 0, completionTokens: 0 };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    onEvent?.({ type: 'attempt', attempt, maxAttempts });

    const onChunk = text => {
      if (firstChunkMs === null) firstChunkMs = Date.now() - startedAt;
      onEvent?.({ type: 'chunk', text, attempt });
    };
    const res = provider === 'ollama'
      ? await streamOllama({ baseUrl: ollamaUrl, model: ollamaModel, messages, onChunk, signal })
      : await streamGemini({ apiKey, model: geminiModel, messages, onChunk, signal });

    lastReply = res.text;
    if (res.usage) {
      totalUsage.promptTokens += res.usage.promptTokens || 0;
      totalUsage.completionTokens += res.usage.completionTokens || 0;
    }

    // Track parse success explicitly: a valid JSON reply like `null` must still go through validation.
    let parsed;
    let parseError = null;
    try {
      parsed = JSON.parse(stripJsonFences(lastReply));
    } catch (e) {
      parseError = e;
    }
    lastErrors = parseError
      ? [`Invalid JSON: ${parseError.message}`]
      : validateGroupPlan(parsed, validTabIds);

    if (lastErrors.length === 0) {
      return {
        ok: true,
        attempt,
        latencyMs: Date.now() - startedAt,
        ttftMs: firstChunkMs,
        usage: totalUsage,
        data: parsed,
        raw: lastReply
      };
    }

    if (attempt < maxAttempts) {
      onEvent?.({ type: 'retry', attempt, errors: lastErrors });
      messages.push({ role: 'assistant', content: lastReply });
      messages.push({
        role: 'user',
        content:
          'Your previous reply failed JSON/schema validation with these errors:\n' +
          lastErrors.map(e => `- ${e}`).join('\n') +
          '\n\nFix all errors and return ONLY valid raw JSON matching the schema.'
      });
    }
  }

  return {
    ok: false,
    attempt: maxAttempts,
    latencyMs: Date.now() - startedAt,
    ttftMs: firstChunkMs,
    usage: totalUsage,
    errors: lastErrors,
    raw: lastReply
  };
}
