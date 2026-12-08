import { Check } from 'lucide-react';
import { useContext, useId, type KeyboardEvent } from 'react';
import { DesktopAppearanceContext } from './desktop-appearance-context';
import { Button } from '@realiz3r/worka-ui';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { USER_MESSAGE_COLORS, setUserMessageColor, useUserMessageColor } from './user-message-color';

export function UserMessageColorPicker({ onSaved }: { onSaved(saved: boolean): void }) {
  useHostLocale();
  const id = useId();
  const desktop = useContext(DesktopAppearanceContext);
  const current = useUserMessageColor();
  const selected = desktop?.appearance.userMessageColor ?? current;
  const choice = USER_MESSAGE_COLORS.find(color => color.id === selected)!;
  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    const index = options.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 :
      (index + (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1) + options.length) % options.length;
    options[next]!.focus();
    options[next]!.click();
  };
  return <section className="appearance-settings-section" aria-labelledby={id}>
    <div className="appearance-message-color-heading">
      <h3 id={id}>{ui('我的消息颜色')}</h3>
      <span aria-live="polite">{ui(choice.label)}</span>
    </div>
    <div className="appearance-message-colors" role="radiogroup" aria-labelledby={id} onKeyDown={navigate}>
      {USER_MESSAGE_COLORS.map(color => <Button key={color.id} type="button" variant="ghost" role="radio"
        aria-label={ui(color.label)} title={ui(color.label)} aria-checked={color.id === selected}
        tabIndex={color.id === selected ? 0 : -1} onClick={() => {
          if (desktop) void desktop.update({ userMessageColor: color.id }).then(onSaved);
          else onSaved(setUserMessageColor(color.id));
        }}>
        <span className="appearance-message-swatch" data-color={color.id} style={{ background: `var(--ui-user-message-${color.id})` }}>
          {color.id === selected && <Check size={16} aria-hidden="true" />}
        </span>
      </Button>)}
    </div>
  </section>;
}
