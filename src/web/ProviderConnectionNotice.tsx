import { ShieldCheck } from 'lucide-react';
import { ui } from './ui-copy';

export function ProviderConnectionNotice({ publishing = false }: { publishing?: boolean }) {
  return <p className="market-publish-reassure"><ShieldCheck size={15} aria-hidden="true"/><span>{
    publishing
      ? ui('不会包含你的个人账号与本机数据，别人获取后会绑定自己的账号。')
      : ui('添加后绑定你自己的账号即可使用。')
  }</span></p>;
}
