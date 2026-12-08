import { buttonVariants } from '@realiz3r/worka-ui/components/ui/button';
import type { RepositoryAuthorization } from '../github-repository';
import { Check, Copy, ExternalLink, GitBranch, KeyRound } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';

/** Device sign-in: the code to type, one button to the page, and what the access is for. */
export function DesktopImportAuthorization({authorizations,purpose='import',heading=true}: {authorizations: RepositoryAuthorization[];purpose?:'import'|'publish';
  /** False where the surrounding card already introduces the sign-in step. */ heading?: boolean}) {
  useHostLocale();
  return <>{authorizations.map(auth => <DeviceCode key={auth.origin} auth={auth} purpose={purpose} heading={heading} />)}</>;
}

function DeviceCode({auth,purpose,heading}: {auth: RepositoryAuthorization; purpose: 'import'|'publish'; heading: boolean}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => { if (!copied) return; const timer = window.setTimeout(() => setCopied(false), 1600); return () => clearTimeout(timer); }, [copied]);
  const copy = () => { void navigator.clipboard?.writeText(auth.userCode).then(() => setCopied(true), () => {}); };
  const isPublish = purpose === 'publish';
  const steps = isPublish
    ? ui('点下方按钮打开网页，填入这串验证码，完成后会自动继续。')
    : ui("打开授权页面并输入此代码，完成后会自动继续导入。");
  return <div className="github-auth" data-heading={heading || undefined} role="status">
    {heading ? <div className="github-auth-head">
      <span className="ui-tile" data-tone="neutral" aria-hidden="true">{isPublish ? <KeyRound size={16}/> : <GitBranch size={16}/>}</span>
      <span className="github-auth-copy"><strong>{isPublish ? ui('先验证一次账号') : ui("在浏览器中连接 GitHub")}</strong><small>{steps}</small></span>
    </div> : <p className="github-auth-steps">{steps}</p>}
    <div className="github-auth-code">
      <code aria-label={ui("授权代码")}>{auth.userCode}</code>
      <button type="button" className="icon-button" aria-label={copied ? ui("已复制") : ui("复制代码")} onClick={copy}>{copied ? <Check size={15}/> : <Copy size={15}/>}</button>
    </div>
    <a className={buttonVariants({size: "default",variant: "default" }) + " w-full"} href={auth.verificationUri} target="_blank" rel="noopener noreferrer">{isPublish ? ui('打开验证页面') : ui("打开 GitHub 授权")}<ExternalLink size={14} aria-hidden="true"/></a>
    <p className="github-auth-note">{isPublish ? ui('只需验证这一次，之后发布无需重复操作。') : `${new URL(auth.origin).hostname} · ${ui("GitHub OAuth 的 repo 权限包含仓库读写；Worka 导入仅执行读取。")}`}</p>
  </div>;
}
