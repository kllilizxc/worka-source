import { Button, Checkbox, Input, Label } from '@realiz3r/worka-ui';
import { useEffect, useState } from 'react';
import type { DecisionStatus } from '../decision-settings';
import { useWorkbenchClient } from './connection-context';
import { ui } from './ui-copy';

const DEFAULT_DECISIONS_MODEL = 'gpt-6-luna';

/** API credentials are write-only; the host returns presence, never the key. */
export function DecisionSettingsPanel() {
  const client = useWorkbenchClient();
  const [status,setStatus] = useState<DecisionStatus>();
  const [model,setModel] = useState(DEFAULT_DECISIONS_MODEL);
  const [experimental,setExperimental] = useState(false);
  const [key,setKey] = useState('');
  const [busy,setBusy] = useState(false);
  const [message,setMessage] = useState('');
  const [error,setError] = useState('');
  const resolvedModel = model.trim() || DEFAULT_DECISIONS_MODEL;
  function apply(next:DecisionStatus) { if (!next) return; setStatus(next); setModel(next.model); setExperimental(next.experimental); }
  useEffect(() => {
    let live=true;
    void client.rpc('decisions.settings.get',{}).then(value => { if(live) apply(value); }, cause => { if(live) setError(cause instanceof Error ? cause.message : ui('没能读取模型设置')); });
    return () => { live=false; };
  },[client]);
  async function perform(action:()=>Promise<DecisionStatus>) {
    setBusy(true);setMessage('');setError('');
    try { apply(await action()); setMessage(ui('已保存')); }
    catch(cause) { setError(cause instanceof Error ? cause.message : ui('没能保存模型设置')); }
    finally { setBusy(false); }
  }
  async function test() {
    setBusy(true);setMessage('');setError('');
    try {
      const result=await client.rpc('decisions.test',{});apply(result.status);
      if(result.ok)setMessage(ui('测试成功'));else setError(result.error ?? ui('测试失败'));
    } catch(cause) { setError(cause instanceof Error ? cause.message : ui('测试失败')); }
    finally { setBusy(false); }
  }
  return <section className="desktop-settings-section" aria-labelledby="decisions-api-title">
    <div className="desktop-section-heading"><h3 id="decisions-api-title">{ui('OpenAI 判断 API')}</h3></div>
    <div className="desktop-key-field">
      <Label htmlFor="decisions-key">{ui('API 密钥')}</Label>
      <Input id="decisions-key" type="password" autoComplete="off" value={key} placeholder={status?.configured ? '••••••••' : ''} disabled={busy}
        onChange={event=>setKey(event.target.value)} />
    </div>
    <div className="desktop-actions">
      <Button size="sm" disabled={busy || !key.trim()} onClick={()=>void perform(async()=>{const result=await client.rpc('decisions.key.set',{key});setKey('');return result;})}>{ui('保存密钥')}</Button>
      <Button size="sm" variant="secondary" disabled={busy || !status?.configured} onClick={()=>void perform(async()=>{const result=await client.rpc('decisions.key.set',{key:null});setKey('');return result;})}>{ui('清除密钥')}</Button>
      <Button size="sm" variant="secondary" disabled={busy || !status?.configured} onClick={()=>void test()}>{ui('测试连接')}</Button>
    </div>
    <div className="desktop-key-field">
      <Label htmlFor="decisions-model">{ui('API 模型')}</Label>
      <Input id="decisions-model" value={model} placeholder={DEFAULT_DECISIONS_MODEL} disabled={busy} onChange={event=>setModel(event.target.value)} />
    </div>
    <Label className="flex items-center gap-2"><Checkbox checked={experimental} disabled={busy} onCheckedChange={value=>setExperimental(value===true)} />{ui('启用实验性判断 API')}</Label>
    <Button size="sm" variant="secondary" disabled={busy || !status || (resolvedModel===status.model && experimental===status.experimental)} onClick={()=>void perform(()=>client.rpc('decisions.settings.save',{model:resolvedModel,experimental}))}>{ui('保存 API 设置')}</Button>
    {status && <p className="desktop-login-copy">{status.path==='openai' ? ui('当前路径：判断 API') : ui('当前路径：备用模型')} · {ui('今日调用 {p0} 次，输入 {p1} / 输出 {p2} tokens',{p0:status.today.calls,p1:status.today.inputTokens,p2:status.today.outputTokens})}</p>}
    {message && <p className="desktop-feedback" role="status">{message}</p>}
    {error && <p className="desktop-feedback is-error" role="alert">{error}</p>}
  </section>;
}
