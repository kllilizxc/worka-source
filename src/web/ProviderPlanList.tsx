import type { ProviderPlan } from '../provider-dependencies';
import { ExternalAnchor } from './ExternalAnchor';
import { StatusBadge } from './PanelChrome';
import { ui } from './ui-copy';
import './provider-plan.css';

/** Install and update consent show the same host-process dependency facts. */
export function ProviderPlanList({ plan }: { plan: ProviderPlan[] }) {
  if (!plan.length) return null;
  return <section className="provider-plan" aria-label={ui('共享后台依赖')}>
    <h4>{ui('共享后台依赖')}</h4>
    {plan.map(item => <div className="provider-plan-row" key={item.packageName}>
      <span className="provider-plan-copy"><strong>{item.packageName}</strong><small>{item.version} · {ui('兼容范围 {p0}', { p0: item.range })}{item.consumers.length > 0 && <> · {ui('现有 {p0} 个使用者', { p0: item.consumers.length })}</>}{item.requirementSource || item.source ? <> · <ExternalAnchor href={(item.requirementSource || item.source)!}>{ui('查看来源')}</ExternalAnchor></> : null}</small></span>
      <StatusBadge tone={item.action === 'reuse' ? 'neutral' : 'warning'}>{item.action === 'reuse' ? ui('复用已安装') : item.action === 'upgrade' ? ui('更新共享后台') : ui('将安装')}</StatusBadge>
    </div>)}
    <p>{ui('这些后台由便笺共享，在宿主中运行。')}</p>
  </section>;
}
