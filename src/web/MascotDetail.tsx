import { useState, type ReactNode } from 'react';
import { Button } from '@realiz3r/worka-ui';
import { packRef, type MascotPackListing } from '../shared/mascot/pack';
import type { MascotAppearance } from '../shared/mascot/appearance';
import type { MascotDesignResolver } from '../shared/mascot/renderer';
import { useMascotAppearance } from './mascot-preference';
import { useMascotCatalog, usePreviewCatalog, type MascotChoice } from './mascot-packs';
import { MascotStage } from './MascotStage';
import { useTheme } from './themes';
import { ui } from './ui-copy';

/**
 * The live try-on shared by market packs and Worka's own designs: a stage with the real composer face,
 * and chips over the offered bodies and eyes plus the person's current ones, since they combine freely.
 */
function MascotTryOn({ bodies, eyes, resolver, bodyChoices, eyesChoices, failed, footer }: {
  bodies: string[]; eyes: string[]; resolver: MascotDesignResolver; bodyChoices: MascotChoice[]; eyesChoices: MascotChoice[];
  failed?: boolean; footer?: (choice: MascotAppearance) => ReactNode;
}) {
  const mine = useMascotAppearance();
  const { theme } = useTheme();
  const [choice, setChoice] = useState<MascotAppearance>(() => ({ ...mine, bodyId: bodies[0] ?? mine.bodyId, eyesId: eyes.includes(mine.eyesId) ? mine.eyesId : eyes[0] ?? mine.eyesId }));
  const [open, setOpen] = useState(false);
  const label = (id: string, list: MascotChoice[]) => {
    const found = list.find(item => item.id === id);
    return found ? (found.pack ? found.label : ui.known(found.label)) : id;
  };
  // The offered designs first, then the person's current one, so the mix is one tap away.
  const options = (own: string[], current: string) => own.includes(current) ? own : [...own, current];
  const chips = (kind: 'bodyId' | 'eyesId', own: string[], list: MascotChoice[]) => {
    const ids = options(own, kind === 'bodyId' ? mine.bodyId : mine.eyesId);
    if (ids.length < 2) return null;
    return <div><span className="market-mascot-choice-label">{kind === 'bodyId' ? ui("身体") : ui("眼睛")}</span>
      <div className="library-filters" role="radiogroup" aria-label={kind === 'bodyId' ? ui("身体") : ui("眼睛")}>
        {ids.map(id => <button key={id} role="radio" aria-checked={choice[kind] === id} aria-pressed={choice[kind] === id} onClick={() => setChoice(current => ({ ...current, [kind]: id }))}>
          {label(id, list)}{!own.includes(id) && <span>{ui("你现在的")}</span>}
        </button>)}
      </div></div>;
  };
  return <section className="market-section market-mascot" aria-label={ui("试一试")}>
    <h4 className="market-label">{ui("试一试")}<small>{ui("一起看看输入框和气泡：它会看你的指针，点它会跳一下")}</small></h4>
    {failed ? <p className="market-caption" role="alert">{ui("这个形象包没能画出来，安装后也会退回默认形象。")}</p>
      : <MascotStage appearance={choice} resolver={resolver} colorScheme={theme?.colorScheme === 'dark' ? 'dark' : 'light'} open={open} onToggle={() => setOpen(value => !value)} />}
    <div className="market-mascot-choices">
      {chips('bodyId', bodies, bodyChoices)}
      {chips('eyesId', eyes, eyesChoices)}
    </div>
    {footer?.(choice)}
  </section>;
}

/** A market pack, drawn from its preview folder in its own sandbox before anything is installed. */
export function MascotDetail({ pack }: { pack: MascotPackListing }) {
  const { catalog, failed } = usePreviewCatalog(pack);
  const { manifest } = pack;
  return <MascotTryOn bodies={manifest.bodies.map(body => packRef(manifest.id, body.id))} eyes={manifest.eyes.map(item => packRef(manifest.id, item.id))}
    resolver={catalog.resolver} bodyChoices={catalog.bodies} eyesChoices={catalog.eyes} failed={failed}
    footer={() => <p className="market-caption">{ui("身体和眼睛可以和其他形象自由搭配。安装后在个人菜单「外观」里选择；它能改变输入框和气泡的样子，在沙盒里运行，读不到你的数据。")}</p>} />;
}

/** One of Worka's own bodies, tried on with every eye style; 使用 applies the chosen pair right away. */
export function BuiltinMascotDetail({ bodyId, onUse }: { bodyId: string; onUse(choice: MascotAppearance): void }) {
  const catalog = useMascotCatalog();
  const eyes = catalog.eyes.filter(item => !item.pack).map(item => item.id);
  return <MascotTryOn bodies={[bodyId]} eyes={eyes} resolver={catalog.resolver} bodyChoices={catalog.bodies} eyesChoices={catalog.eyes}
    footer={choice => <div className="market-mascot-use">
      <Button className="market-install" variant="default" onClick={() => onUse(choice)}>{ui("用这个形象")}</Button>
      <p className="market-caption">{ui("随 Worka 内置，不用安装。之后也可以在个人菜单「外观」里换。")}</p>
    </div>} />;
}
