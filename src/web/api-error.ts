import { PRIVATE_MEMBER_REASON } from '../market/types';
import type { JsonValue } from '../protocol';
import { ui, uiLocale } from './ui-copy';

type ErrorInfo = { code?: string; status?: number; details?: JsonValue };
type MessageKey = Parameters<typeof ui>[0];

const statusMessages: Partial<Record<number, MessageKey>> = {
  400: '请求无效，请检查输入。',
  401: '工作台连接已过期，请刷新页面',
  403: '没有权限执行此操作。',
  404: '找不到请求的资源。',
  409: '数据已更改，请刷新后检查最新内容。',
  413: '请求内容过大',
  429: '请求过于频繁，请稍后再试。',
  500: 'Worka 遇到内部错误。',
  503: 'Worka 服务暂时不可用。',
};

function statusMessage(status?: number): string {
  const key = status && statusMessages[status];
  return key ? ui(key) : status ? ui('工作台请求失败（{p0}）', { p0: status }) : ui('工作台请求失败');
}

export function publicationErrorMessage(text:string):string {
  const suffix='\n'+PRIVATE_MEMBER_REASON;
  // The preceding note name is authored by the user and must pass through unchanged.
  return text.endsWith(suffix) ? text.slice(0,-suffix.length)+' — '+ui(PRIVATE_MEMBER_REASON) : ui.known(text);
}

function desktopCompatibilityMessage(details: JsonValue | undefined): string {
  if (details && typeof details === 'object' && !Array.isArray(details)) {
    const {packageName, version, dependency, actualVersion, required} = details as Record<string, JsonValue>;
    if ([packageName, version, dependency, actualVersion].every(value => typeof value === 'string')
      && Array.isArray(required) && required.length && required.every(value => typeof value === 'string'))
      return ui('桌面后台 {p0}（{p1}）与 {p2} 不兼容：当前 {p3}，需要 {p4}。请更新桌面后重试。', {
        p0:packageName as string, p1:version as string, p2:dependency as string, p3:actualVersion as string, p4:required.join(' & '),
      });
  }
  return ui('桌面后台与当前 Worka 不兼容，请更新桌面后重试。');
}

export class WorkbenchApiError extends Error {
  readonly code?: string;
  readonly details?: JsonValue;
  readonly status?: number;

  constructor(message: string, options: ErrorInfo & ErrorOptions = {}) {
    super(ui.known(message), options);
    this.name = 'WorkbenchApiError';
    this.code = options.code;
    this.details = options.details;
    this.status = options.status;
  }

  /** Only error envelopes enter here. Successful data, note titles and agent output are user content. */
  static fromServer(message: string | undefined, options: ErrorInfo = {}, fallback?: string): WorkbenchApiError {
    let display: string;
    if (options.code === 'desktop-extension-incompatible') display = desktopCompatibilityMessage(options.details);
    else if (options.code === 'session-history-corrupt') display = ui('此对话的历史暂时无法安全读取，原始数据已保留。');
    else if (!message) display = statusMessage(options.status);
    else if (options.code === 'private-publication-reference') display = publicationErrorMessage(message);
    else if (options.code === 'internal-error' && message === 'Internal server error') display = ui('Worka 遇到内部错误。');
    else if (options.code === 'not-found' && message === 'Resource not found') display = ui('找不到请求的资源。');
    else {
      display = ui.known(message);
      if (display === message && /^en\b/.test(uiLocale()) && /\p{Script=Han}/u.test(message)) display = fallback ?? statusMessage(options.status);
    }
    return new this(display, { ...options, ...(message && message !== display ? { cause: message } : {}) });
  }
}
