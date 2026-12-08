const REACT_ERROR_HINTS: Record<string, string> = {
  '31': 'Objects are not valid as a React child（直接将非文本对象作为子元素渲染）',
  '130': 'Element type is invalid（组件类型无效，可能导入了 undefined 或混用了默认/具名导出）',
  '185': 'Maximum update depth exceeded（渲染更新循环超限，常见于 useLayoutEffect/useEffect/ref 同步反复触发 setState）',
  '300': 'Rendered fewer hooks than expected（Hooks 调用数量少于上次渲染，常见于条件分支或提前 return）',
  '301': 'Too many re-renders（渲染阶段直接调用 setState 导致无限重渲染）',
  '310': 'Rendered more hooks than during the previous render（Hooks 调用数量多于上次渲染，常见于条件分支内调用 Hook）',
  '321': 'Invalid hook call（无效的 Hook 调用）',
  '418': 'Hydration text mismatch（水合文本不一致）',
  '425': 'Hydration content mismatch（水合内容不一致）',
  '426': 'A component suspended while responding to synchronous input（同步输入期间触发了未包裹 Suspense 的挂起）',
};

function decodeMinifiedReactMessage(text: string): string {
  return text.replace(/Minified React error #(\d+); visit (?:https?:\/\/[^\s<>"']+|\[address\])[^[]*/gi, (_match, code: string) => {
    const hint = REACT_ERROR_HINTS[code];
    return hint ? `React error #${code}: ${hint} ` : `React error #${code} `;
  }).trim();
}

/** Bounded, redacted frontend evidence shared by host and browser. */
export function safeFrontendMessage(value: unknown): string {
  const redacted = (typeof value === 'string' ? value : 'Frontend unavailable')
    .slice(0, 4096)
    .replace(/(?:https?|wss?):\/\/[^\s<>"']+/gi, '[address]')
    .replace(/\b(?:bearer\s+\S+|(?:token|password|secret|authorization|api[-_]?key)\s*[:=]\s*[^\s,;]+)/gi, '[redacted]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ');
  return decodeMinifiedReactMessage(redacted).slice(0, 320);
}
