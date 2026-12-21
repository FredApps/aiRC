// Exact matches only. A model-shaped alias can still contain private metadata.
const models = new Map([
  ['codex', new Set([
    'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna',
    'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex', 'gpt-5.3-codex-spark',
    'gpt-5.2', 'gpt-5.2-codex', 'gpt-5.1-codex-max', 'gpt-5.1-codex-mini',
    'gpt-5.1-codex', 'gpt-5-codex', 'gpt-5', 'o3', 'o4-mini',
  ])],
  ['claude', new Set([
    'opus', 'sonnet', 'haiku', 'claude-sonnet-5-5', 'claude-opus-4-7',
    'claude-opus-4-6', 'claude-sonnet-4-6', 'claude-opus-4-5', 'claude-sonnet-4-5',
    'claude-haiku-4-5', 'claude-opus-4-5-20251101', 'claude-sonnet-4-5-20250929',
    'claude-haiku-4-5-20251001', 'claude-opus-4-1-20250805', 'claude-opus-4-20250514',
    'claude-sonnet-4-20250514',
  ])],
]);

export function knownModel(provider, value) {
  if (models.get(provider)?.has(value)) return value;
}
