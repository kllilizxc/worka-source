import { Button, Label, ScrollArea, Switch } from '@realiz3r/worka-ui';
import { CopyPlus, Paintbrush, Upload } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { DEFAULT_MASCOT_APPEARANCE, type MascotAppearance } from '../shared/mascot/appearance';
import { packRef, parsePackRef } from '../shared/mascot/pack';
import { useWorkbenchRpc } from './connection-context';
import { PanelHeader } from './PanelChrome';
import { MascotBubblePreview } from './MascotBubblePreview';
import { ProfileTile } from './ProfileTile';
import { useHostLocale } from './locales';
import { useMascotAppearance, useUpdateMascotAppearance } from './mascot-preference';
import { refreshMascotPacks, useMascotCatalog } from './mascot-packs';
import { MascotAppearanceChoices, MascotPreview, mascotChoiceText } from './MascotAppearanceChoices';
import { ThemePicker, useTheme } from './themes';
import { UserMessageColorPicker } from './UserMessageColorPicker';
import { ui } from './ui-copy';
import { escapeLayer, useEscapeBack } from './use-escape-back';
import { useMediaQuery } from './use-media-query';
import './desktop-control.css';
import './mascot-appearance-settings.css';

export { MascotPreview } from './MascotAppearanceChoices';

export function MascotAppearanceSettings({ onReturnFocus, onPublishMascot }: { onReturnFocus?(): void; onPublishMascot?(packId: string): void }) {
  useHostLocale();
  const rpc = useWorkbenchRpc();
  const appearance = useMascotAppearance();
  const updateAppearance = useUpdateMascotAppearance();
  const catalog = useMascotCatalog();
  const { theme } = useTheme();
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const themeTitleId = useId();
  const backgroundTitleId = useId();
  const mascotTitleId = useId();
  const expandedBlurId = useId();
  const composerBlurId = useId();
  const hoverBlurId = useId();
  const descriptionId = useId();
  const [open, setOpen] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [forkBusy, setForkBusy] = useState(false);
  const [forkNotice, setForkNotice] = useState<string>();
  const close = () => { dialog.current?.close(); setOpen(false); onReturnFocus?.(); };
  useEscapeBack(open, escapeLayer.confirmation, close, dialog);
  useEffect(() => {
    if (!open) { dialog.current?.close(); return; }
    setForkNotice(undefined);
    void refreshMascotPacks();
    dialog.current?.showModal();
    dialog.current?.focus({ preventScroll: true });
  }, [open]);
  const choose = async (patch: Partial<MascotAppearance>) => {
    const saved = await updateAppearance(patch);
    setSaveError(!saved);
    return saved;
  };
  const bodyRef = parsePackRef(appearance.bodyId);
  const eyesRef = parsePackRef(appearance.eyesId);
  const activePackId = bodyRef?.packId ?? eyesRef?.packId;
  const forkCurrentPack = async () => {
    if (!activePackId || forkBusy) return;
    setForkBusy(true);
    setForkNotice(undefined);
    try {
      const forked = await rpc('mascot.packs.fork', { id: activePackId });
      await refreshMascotPacks();
      const nextAppearance: Partial<MascotAppearance> = {
        ...(bodyRef?.packId === activePackId ? { bodyId: packRef(forked.manifest.id, bodyRef.entryId) } : {}),
        ...(eyesRef?.packId === activePackId ? { eyesId: packRef(forked.manifest.id, eyesRef.entryId) } : {}),
      };
      if (!await choose(nextAppearance)) return;
      setForkNotice(ui('已创建个人版“{p0}”', { p0: forked.manifest.name }));
    } finally {
      setForkBusy(false);
    }
  };
  const body = catalog.bodies.find(item => item.id === appearance.bodyId) ?? catalog.bodies.find(item => item.id === DEFAULT_MASCOT_APPEARANCE.bodyId)!;
  const eyes = catalog.eyes.find(item => item.id === appearance.eyesId) ?? catalog.eyes.find(item => item.id === DEFAULT_MASCOT_APPEARANCE.eyesId)!;
  const selection = `${mascotChoiceText(body, 'label')} · ${mascotChoiceText(eyes, 'label')}`;
  const pinPreview = useMediaQuery('(min-width: 681px) and (min-height: 740px)');
  const preview = <div className="appearance-conversation-preview" data-expanded-blur={appearance.expandedBlur !== false}>
    <span className="appearance-user-message-preview">{ui('有什么想法？')}</span>
    <MascotBubblePreview appearance={appearance} resolver={catalog.resolver} colorScheme={theme?.colorScheme === 'dark' ? 'dark' : 'light'} />
    <MascotPreview appearance={appearance} resolver={catalog.resolver} expanded />
  </div>;
  return <>
    <ProfileTile icon={<Paintbrush size={16} />} title={ui('外观')} detail={ui('主题、消息颜色、背景与吉祥物')} onClick={() => { setSaveError(false); setOpen(true); }} />
    {createPortal(<dialog ref={dialog} className="desktop-settings mascot-settings appearance-settings" tabIndex={-1} aria-labelledby={titleId} aria-describedby={descriptionId}
      onClick={event => { if (event.target === event.currentTarget) close(); }}
      onCancel={event => { event.preventDefault(); close(); }}>
      <PanelHeader icon={<Paintbrush size={17} />} title={<span id={titleId}>{ui('外观')}</span>}
        subtitle={<span id={descriptionId}>{ui('主题、消息颜色、背景和吉祥物，调整后立即生效。')} · {ui('当前桌面')}</span>} onClose={close} closeLabel={ui('关闭外观设置')} />
      {saveError && <p className="desktop-feedback is-error appearance-settings-feedback" role="alert">{ui('外观没能保存，请再试一次。')}</p>}
      {open && <>
        {pinPreview && <div className="appearance-preview-frame">{preview}</div>}
        <ScrollArea className="mascot-settings-scroll"><div className="desktop-settings-content mascot-settings-content">
          {!pinPreview && preview}
        <section className="appearance-settings-section" aria-labelledby={themeTitleId}>
          <h3 id={themeTitleId}>{ui('主题')}</h3>
          <ThemePicker onSaved={saved => setSaveError(!saved)} />
        </section>
        <UserMessageColorPicker onSaved={saved => setSaveError(!saved)} />
        <section className="appearance-settings-section" aria-labelledby={mascotTitleId}>
          <div className="appearance-message-color-heading">
            <h3 id={mascotTitleId}>{ui('吉祥物')}</h3>
            <span aria-live="polite">{selection}</span>
          </div>
          <MascotAppearanceChoices appearance={appearance} catalog={catalog} layout="tabs" onChange={next => void choose(next)} />
          {(activePackId || forkNotice) && <div className="mascot-settings-overview">
            {activePackId && <div className="flex flex-wrap items-center justify-center gap-2">
              <Button type="button" size="sm" variant="secondary" disabled={forkBusy} onClick={() => void forkCurrentPack()}>
                <CopyPlus size={14} />{ui('衍生个人版')}
              </Button>
              {onPublishMascot && <Button type="button" size="sm" variant="secondary" onClick={() => { dialog.current?.close(); setOpen(false); onPublishMascot(activePackId); }}>
                <Upload size={14} />{ui('发布或贡献形象')}
              </Button>}
            </div>}
            {forkNotice && <p role="status">{forkNotice}</p>}
          </div>}
        </section>
        <section className="appearance-settings-section" aria-labelledby={backgroundTitleId}>
          <h3 id={backgroundTitleId}>{ui('对话背景')}</h3>
          <div className="mascot-settings-options">
            <div className="mascot-settings-option">
              <div className="mascot-settings-option-copy">
                <Label htmlFor={expandedBlurId}>{ui('展开渐变模糊')}</Label>
                <p id={`${expandedBlurId}-description`}>{ui('展开主对话时，背景从上到下逐渐加深，模糊也随之增强。')}</p>
              </div>
              <Switch id={expandedBlurId} aria-describedby={`${expandedBlurId}-description`} checked={appearance.expandedBlur !== false} onCheckedChange={checked => void choose({ expandedBlur: checked })} />
            </div>
            <div className="mascot-settings-option">
              <div className="mascot-settings-option-copy">
                <Label htmlFor={composerBlurId}>{ui('输入框模糊背景')}</Label>
                <p id={`${composerBlurId}-description`}>{ui('开启时输入框透出柔和模糊的桌面内容，关闭后使用实色底板。')}</p>
              </div>
              <Switch id={composerBlurId} aria-describedby={`${composerBlurId}-description`} checked={appearance.composerBlur !== false} onCheckedChange={checked => void choose({ composerBlur: checked })} />
            </div>
            <div className="mascot-settings-option" data-hover-only="">
              <div className="mascot-settings-option-copy">
                <Label htmlFor={hoverBlurId}>{ui('悬停模糊背景')}</Label>
                <p id={`${hoverBlurId}-description`}>{ui('悬停预览消息时，在输入框上方叠加纯模糊无阴影背景。')}</p>
              </div>
              <Switch id={hoverBlurId} aria-describedby={`${hoverBlurId}-description`} checked={Boolean(appearance.hoverBlur)} onCheckedChange={checked => void choose({ hoverBlur: checked })} />
            </div>
          </div>
        </section>
      </div></ScrollArea></>}
    </dialog>, document.body)}
  </>;
}
