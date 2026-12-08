import { defineMessages } from '@dsh-workbench/runtime/internal';
import { LoaderCircle } from 'lucide-react';
import { useHostMessages } from './locales';
import { WorkaMark } from './WorkaMark';
import { ModelSetupArtwork } from './ModelSetupArtwork';
import { modelDownloadPercent, type ModelSetupPhase } from './desktop-model-setup';
import './model-setup.css';
export { ModelProviderMark } from './ModelProviderMark';

export const modelSetupMessages = defineMessages('zh-CN', {
  title: '连接模型', subtitle: '选择你常用的提供方，连接后即可开始。',
  loading: '正在获取模型…', downloading: '正在下载…', preparing: '正在准备接入…',
  saving: '正在保存…', removing: '正在移除…',
  loadingHint: '模型就绪后会自动显示。', preparingHint: '准备完成后会自动获取模型。',
  downloadHint: '只需下载一次，完成后会自动继续。',
  timeout: '获取模型超时，请重试。已下载的内容会保留。',
  failed: '没能获取模型', needsDownload: '下载后即可接入',
  retry: '重新获取模型', login: '登录后重新检测', configureApiKey: '配置 API Key',
  select: '使用此模型', close: '关闭', cancel: '取消',
}, { en: {
  title: 'Connect a model', subtitle: 'Choose your provider to get started.',
  loading: 'Loading models…', downloading: 'Downloading…', preparing: 'Preparing connection…',
  saving: 'Saving…', removing: 'Removing…',
  loadingHint: 'Available models will appear automatically.',
  preparingHint: 'Models will load when the connection is ready.',
  downloadHint: 'A one-time download. Setup continues automatically.',
  timeout: 'Loading models timed out. Try again; downloaded files are kept.',
  failed: 'Could not load models', needsDownload: 'Download to connect',
  retry: 'Reload models', login: 'Check after signing in', configureApiKey: 'Configure API Key',
  select: 'Use model', close: 'Close', cancel: 'Cancel',
} });

/** Decorative identity, not a second progress display or a list of product claims. */
export function ModelSetupIntro({ titleId }: { titleId: string }) {
  const m = useHostMessages(modelSetupMessages);
  return <aside className="model-setup-intro">
    <div className="model-setup-brand"><WorkaMark size={24} /><span>Worka</span></div>
    <div className="model-setup-art"><ModelSetupArtwork /></div>
    <div className="model-setup-intro-copy"><h2 id={titleId}>{m.title}</h2><p>{m.subtitle}</p></div>
  </aside>;
}

/** Exactly one busy surface. Unknown-duration work never gets a made-up percentage. */
export function ModelSetupLoading({ phase, percent, providerName }: { phase: ModelSetupPhase; percent?: number; providerName?: string }) {
  const m = useHostMessages(modelSetupMessages);
  const value = phase === 'downloading' ? modelDownloadPercent(percent) : undefined;
  return <div className="model-setup-loading">
    <div className="model-setup-loading-heading">
      <span className="model-setup-loading-icon"><LoaderCircle size={22} className="animate-spin" aria-hidden="true" /></span>
      <div role="status"><strong>{m[phase]}</strong>{providerName && <span>{providerName}</span>}</div>
      {value !== undefined && <span className="model-setup-percent" aria-hidden="true">{value}%</span>}
    </div>
    <div className={`model-setup-progress${value === undefined ? ' is-indeterminate' : ''}`}
      role="progressbar" aria-label={m[phase]} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}>
      <span style={value === undefined ? undefined : { width: `${value}%` }} />
    </div>
    <p className="desktop-login-copy">{phase === 'downloading' ? m.downloadHint : phase === 'preparing' ? m.preparingHint : m.loadingHint}</p>
  </div>;
}
