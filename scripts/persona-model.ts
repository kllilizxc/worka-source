import defaultPersonaSelection from './persona-model.json';

export { defaultPersonaSelection };
export const defaultPersonaModel = `${defaultPersonaSelection.provider}/${defaultPersonaSelection.model}/${defaultPersonaSelection.reasoningEffort}`;

/** Only the isolated, Desktop-composed Codex backend is currently provisioned. */
export function parsePersonaModel(model: string) {
  const [provider, name, effort, ...rest] = model.split('/');
  if (!provider || !name || rest.length || (effort !== undefined && !effort)) throw new Error('--model must be relay-codex/model[/effort]');
  if (provider !== 'relay-codex') throw new Error(`Unsupported persona model provider ${provider}; use relay-codex/model[/effort]. Other providers do not yet have isolated persona credentials and storage.`);
  return { provider, name, effort };
}
