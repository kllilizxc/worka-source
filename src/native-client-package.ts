/** Browser identity stays fixed when the containing Worka package is renamed for publication. */
export const NATIVE_CLIENT_PACKAGE = '@realiz3r/worka-native-bridge';
export const NATIVE_CLIENT_INJECT = [
  '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-api-workspace-controller',
  '@deepseek-ai/dsh-client-ui-layout',
  '@deepseek-ai/dsh-client-ui-sidebar-right',
  '@deepseek-ai/dsh-client-ui-sidebar',
  '@deepseek-ai/dsh-client-ui-conversation',
  '@deepseek-ai/dsh-client-ui-workspace',
  '@deepseek-ai/dsh-client-locale',
];

export const NATIVE_STEERING_PACKAGE = '@realiz3r/worka-native-steering';
export const NATIVE_STEERING_INJECT = [NATIVE_CLIENT_PACKAGE, '@deepseek-ai/dsh-client-ui-chat'];

/** The application owns this policy; optional plugins cannot promote themselves. */
export const NATIVE_REQUIRED_ENTRIES = [
  '@deepseek-ai/dsh-client-modules',
  '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-client-ui-renderer',
  '@deepseek-ai/dsh-client-ui-layout',
  '@deepseek-ai/dsh-client-ui-session',
  '@deepseek-ai/dsh-client-ui-chat',
  '@deepseek-ai/dsh-client-ui-sidebar',
  NATIVE_CLIENT_PACKAGE,
] as const;

/** Standalone DSH admin/settings pages never rendered inside an embedded Worka conversation frame. */
export const NATIVE_EMBEDDED_EXCLUDED_ENTRIES = [
  '@deepseek-ai/dsh-client-ui-settings-account',
  '@deepseek-ai/dsh-client-ui-settings-models',
  '@deepseek-ai/dsh-client-ui-settings-general',
  '@deepseek-ai/dsh-client-ui-settings-plugin-inventory',
  '@deepseek-ai/dsh-client-ui-settings-plugins',
  '@deepseek-ai/dsh-client-ui-settings-shell',
  '@deepseek-ai/dsh-client-ui-settings-agent-loop',
  '@deepseek-ai/dsh-client-ui-settings-subagent',
  '@deepseek-ai/dsh-client-ui-settings-web-search',
  '@deepseek-ai/dsh-client-ui-settings-session-log',
  '@deepseek-ai/dsh-client-ui-plugin-manager',
  '@deepseek-ai/dsh-client-ui-entry-customization',
  '@deepseek-ai/dsh-cordis-client-runner',
  '@deepseek-ai/dsh-client-ui-cordis',
  '@deepseek-ai/dsh-client-ui-schedule',
  '@deepseek-ai/dsh-client-ui-shortcuts',
  '@deepseek-ai/dsh-client-ui-jobs',
  '@deepseek-ai/dsh-api-job-controller',
  '@deepseek-ai/dsh-client-ui-workflow-run',
] as const;
