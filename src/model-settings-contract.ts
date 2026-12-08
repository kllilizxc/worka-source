/** Only presentation status crosses the frame boundary; DSH owns settings and credentials. */
/** Frame intent survives DSH's token exchange redirect, which clears the query. */
export const MODEL_SETTINGS_FRAME_ATTRIBUTE = 'data-worka-model-settings';
export const MODEL_SETTINGS_BRIDGE = 'worka-model-settings';
export const MODEL_SETTINGS_VERSION = 1;

/** Shared picker data; authentication and persistence remain with DSH. */
export interface ModelSettingsStatus {
  modelSelected: boolean;
  deepseek: boolean;
  codex: boolean;
  claude: boolean;
  providers: Record<string, boolean>;
  defaultModel: import('@deepseek-ai/dsh-api-session-controller').ModelSelection;
  catalog: import('@deepseek-ai/dsh-api-session-controller').ModelCatalog;
}
