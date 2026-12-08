/** Public modules compiled together with one React/SDK identity. */
export const NOTE_RUNTIME_ROOT = '/workbench/note-runtime/';
export const NOTE_RUNTIME_CHUNK_PREFIX = '@worka-note-runtime/';
export const NOTE_RUNTIME_PACK_FILE = 'core-pack.js';
export const NOTE_RUNTIME_REQUEST_BUDGET_MS = 14_000;
export const NOTE_RUNTIME_PACK_PREFIX = '/*worka-pack*/export default ';
export const NOTE_RUNTIME_RELAY_QUERY = 'runtimeRelay';
export const NOTE_RUNTIME_UI_COMPONENTS = ["accordion", "alert", "alert-dialog", "avatar", "badge", "button", "calendar", "card", "chart", "checkbox", "collapsible", "command", "dialog", "drawer", "dropdown-menu", "input", "label", "popover", "progress", "radio-group", "scroll-area", "select", "separator", "sheet", "skeleton", "slider", "switch", "table", "tabs", "textarea", "toggle", "toggle-group", "tooltip"] as const;
export const NOTE_RUNTIME_MODULES: Readonly<Record<string, string>> = {
  react: 'react.js', 'react/jsx-runtime': 'jsx-runtime.js', 'react-dom': 'react-dom.js',
  'react-dom/client': 'react-dom-client.js', 'react-router': 'react-router.js',
  '@realiz3r/worka-ui': 'worka-ui.js',
  ...Object.fromEntries(NOTE_RUNTIME_UI_COMPONENTS.flatMap(name => [[`@/components/ui/${name}`, `ui-${name}.js`], [`@realiz3r/worka-ui/components/ui/${name}`, `ui-${name}.js`]])),
  '@/components/charts': 'worka-charts.js', '@realiz3r/worka-ui/components/charts': 'worka-charts.js',
  '@/lib/utils': 'worka-utils.js', '@realiz3r/worka-ui/lib/utils': 'worka-utils.js',
  recharts: 'recharts.js', 'lucide-react': 'lucide-react.js',
  '@dsh-workbench/react': 'workbench-react.js', '@dsh-workbench/react/internal': 'workbench-react-internal.js',
  '@dsh-workbench/runtime': 'workbench-runtime.js', '@dsh-workbench/runtime/internal': 'workbench-runtime-internal.js', '@dsh-workbench/runtime/view': 'workbench-runtime-view.js',
  '@realiz3r/worka-react': 'workbench-react.js', '@realiz3r/worka-react/internal': 'workbench-react-internal.js',
  '@realiz3r/worka-runtime': 'workbench-runtime.js', '@realiz3r/worka-runtime/internal': 'workbench-runtime-internal.js', '@realiz3r/worka-runtime/view': 'workbench-runtime-view.js',
  zod: 'zod.js',
};
export function noteRuntimeImports(version: string): Record<string, string> {
  return Object.fromEntries(Object.entries(NOTE_RUNTIME_MODULES).map(([name, file]) => [name, `${NOTE_RUNTIME_ROOT}${version}/${file}`]));
}
