import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { Keyboard } from 'lucide-react';
import { PanelHeader } from './PanelChrome';
import { useEscapeBack, escapeLayer } from './use-escape-back';

/** ⌘ on Apple keyboards, Ctrl elsewhere. */
export function modKey() {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent) ? '⌘' : 'Ctrl';
}

type Row = { keys: string[][]; label: string };

export function ShortcutsSheet({ onClose }: { onClose: () => void }) {
  useHostLocale();
  useEscapeBack(true, escapeLayer.search, onClose);
  const mod = modKey();
  const groups: { title: string; rows: Row[] }[] = [
    { title: ui("全局"), rows: [
      { keys: [[mod, 'K'], ['/']], label: ui("搜索与命令") },
      { keys: [[mod, '['], [mod, ']']], label: ui("前后切换已访问页面") },
      { keys: [['?']], label: ui("键盘快捷键") },
      { keys: [['Esc']], label: ui("短按返回，长按回到桌面") },
    ] },
    { title: ui("画布"), rows: [
      { keys: [[ui("双击空白处")]], label: ui("开始一段新对话") },
      { keys: [[ui("拖动空白处")]], label: ui("平移画布") },
      { keys: [[mod, '+'], [mod, '−']], label: ui("放大或缩小") },
      { keys: [[mod, '0']], label: ui("回到 100%") },
      { keys: [['⇧', '1']], label: ui("适合全部便笺") },
      { keys: [[mod, 'Z']], label: ui("撤销删除范围") },
    ] },
    { title: ui("对话"), rows: [
      { keys: [['↵']], label: ui("发送") },
      { keys: [['⇧', '↵']], label: ui("换行") },
      { keys: [['/']], label: ui("调用指令") },
      { keys: [['@']], label: ui("引用文件或对话") },
      { keys: [['←'], ['→']], label: ui("预览图片时切换上下张") },
    ] },
  ];
  return <div className="confirm-modal-backdrop shortcuts-backdrop" role="dialog" aria-modal="true" aria-labelledby="shortcuts-title" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="confirm-dialog shortcuts-sheet" onClick={event => event.stopPropagation()}>
      <PanelHeader icon={<Keyboard size={18} />} title={<span id="shortcuts-title">{ui.rich("键盘快捷键")}</span>} subtitle={ui("随时按 ? 打开")} closeLabel={ui("关闭")} onClose={onClose} />
      <div className="shortcuts-groups">
        {groups.map(group => <section key={group.title}>
          <h4>{group.title}</h4>
          <dl>{group.rows.map(row => <div key={row.label}>
            <dt>{row.label}</dt>
            <dd>{row.keys.map((combo, index) => <span key={index} className="shortcuts-combo">{index > 0 && <i>{ui.rich("或")}</i>}{combo.map(key => <kbd key={key} className="ui-kbd">{key}</kbd>)}</span>)}</dd>
          </div>)}</dl>
        </section>)}
      </div>
    </div>
  </div>;
}
