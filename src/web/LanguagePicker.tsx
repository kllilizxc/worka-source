import { hostLocale, useHostLocaleSelection, useHostMessages } from './locales';
import { hostMessages } from './host-messages';
import { Monitor } from 'lucide-react';

export function LanguagePicker() {
  const { preference } = useHostLocaleSelection();
  const messages = useHostMessages(hostMessages);
  // Languages keep their own names; the short mark fits beside the row label.
  const options = [
    { id: 'system', label: messages.system },
    { id: 'zh-CN', label: '简体中文', short: '中文' },
    { id: 'en', label: 'English', short: 'EN' },
  ];
  return <div className="profile-segments" role="radiogroup" aria-label={messages.language}>
    {options.map(({ id, label, short }) =>
      <button key={id} type="button" role="radio" aria-checked={preference === id} aria-label={label} title={label} onClick={() => hostLocale.setPreference(id)}>
        {short ? <span lang={id}>{short}</span> : <Monitor size={16} aria-hidden="true" />}
      </button>)}
  </div>;
}
