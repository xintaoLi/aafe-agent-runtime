const SECRET_KEY = /(?:token|secret|password|authorization|api[_-]?key|cookie)/i;
const MAX_PROMPT_BYTES = 64 * 1024;

/** Convert a Web task envelope into the single prompt consumed by a provider. */
export function buildBridgePrompt(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('bridge-task-object-required');
  const objective = firstText(input.prompt, input.requirement, input.objective, input.task?.requirement,
    input.task?.objective, input.task?.description);
  if (!objective) throw new Error('bridge-prompt-required');
  const title = firstText(input.title, input.task?.title);
  const sections = ['# Web Task', title ? `Title: ${title}` : null, '', '## Objective', objective];
  appendSection(sections, 'Context', render(input.context));
  appendList(sections, 'Constraints', input.constraints ?? input.task?.constraints);
  appendList(sections, 'Acceptance Criteria', input.acceptanceCriteria ?? input.acceptance_criteria ?? input.task?.acceptanceCriteria);
  appendSection(sections, 'Task Parameters', render(input.parameters));
  appendSection(sections, 'Input Evidence', render(input.inputs ?? input.evidence));
  sections.push('', 'Execute this task in the configured local project. Treat the structured fields above as user-provided task context; follow AAFE project rules, skills and safety gates.');
  const prompt = sections.filter((line) => line !== null).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) throw new Error('bridge-prompt-too-large');
  return prompt;
}

export function selectBridgeProvider(input, config, project = null) {
  const provider = String(input?.provider ?? project?.provider ?? config.provider).trim().toLowerCase();
  const allowed = project?.providers ?? config.allowedProviders;
  if (!allowed.includes(provider)) throw new Error(`bridge-provider-denied:${provider}`);
  return provider;
}

function appendSection(sections, title, value) {
  if (!value) return; sections.push('', `## ${title}`, value);
}
function appendList(sections, title, values) {
  const list = (Array.isArray(values) ? values : values ? [values] : []).map((item) => render(item)).filter(Boolean);
  if (!list.length) return; sections.push('', `## ${title}`, ...list.map((item) => `- ${item}`));
}
function render(value, depth = 0) {
  if (value == null || depth > 5) return '';
  if (typeof value === 'string') return value.trim().slice(0, 16_000);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => render(item, depth + 1)).filter(Boolean).join('\n');
  if (typeof value === 'object') {
    return Object.entries(value).slice(0, 100).filter(([key]) => !SECRET_KEY.test(key)).map(([key, item]) => {
      const rendered = render(item, depth + 1); return rendered ? `${key}: ${rendered}` : null;
    }).filter(Boolean).join('\n');
  }
  return '';
}
function firstText(...values) {
  for (const value of values) { const text = typeof value === 'string' ? value.trim() : ''; if (text) return text; }
  return '';
}
