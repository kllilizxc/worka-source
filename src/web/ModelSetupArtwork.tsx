import { useId } from 'react';

/** Theme-aware, isometric glass artwork. Decorative only; never a provider logo. */
export function ModelSetupArtwork() {
  const id = `model-art-${useId().replace(/:/g, '')}`;
  const face = 'M137 32Q146 27 155 32L240 81Q254 89 240 98L155 148Q146 153 137 148L52 98Q38 90 52 81Z';
  return <svg className="model-setup-artwork" viewBox="0 0 292 270" fill="none" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id={`${id}-top`} x1="67" y1="46" x2="232" y2="140" gradientUnits="userSpaceOnUse">
        <stop stopColor="var(--background)" /><stop offset=".55" stopColor="var(--palette-violet-accent, var(--accent))" /><stop offset="1" stopColor="var(--palette-blue-accent, var(--accent))" />
      </linearGradient>
      <linearGradient id={`${id}-edge`} x1="48" y1="97" x2="244" y2="142" gradientUnits="userSpaceOnUse">
        <stop stopColor="var(--background)" /><stop offset=".5" stopColor="var(--palette-blue-accent, var(--accent))" /><stop offset="1" stopColor="var(--palette-violet-primary, var(--primary))" stopOpacity=".35" />
      </linearGradient>
      <linearGradient id={`${id}-glass`} x1="74" y1="46" x2="213" y2="145" gradientUnits="userSpaceOnUse">
        <stop stopColor="var(--palette-blue-accent, var(--accent))" /><stop offset=".5" stopColor="var(--palette-blue-primary, var(--primary))" stopOpacity=".3" /><stop offset="1" stopColor="var(--palette-violet-primary, var(--primary))" stopOpacity=".5" />
      </linearGradient>
      <linearGradient id={`${id}-spark`} x1="126" y1="64" x2="167" y2="121" gradientUnits="userSpaceOnUse">
        <stop stopColor="var(--palette-blue-primary, var(--primary))" /><stop offset=".55" stopColor="var(--palette-violet-primary, var(--primary))" /><stop offset="1" stopColor="var(--palette-blue-primary, var(--primary))" stopOpacity=".5" />
      </linearGradient>
      <radialGradient id={`${id}-halo`}>
        <stop stopColor="var(--palette-violet-primary, var(--primary))" stopOpacity=".17" /><stop offset="1" stopColor="var(--palette-violet-primary, var(--primary))" stopOpacity="0" />
      </radialGradient>
      <filter id={`${id}-shadow`} x="-35%" y="-40%" width="170%" height="200%" colorInterpolationFilters="sRGB">
        <feDropShadow dx="0" dy="10" stdDeviation="8" floodColor="var(--palette-violet-primary, var(--primary))" floodOpacity=".14" />
      </filter>
      <path id={`${id}-face`} d={face} />
    </defs>
    <ellipse cx="146" cy="174" rx="143" ry="94" fill={`url(#${id}-halo)`} />
    <ellipse cx="146" cy="140" rx="125" ry="65" transform="rotate(-21 146 140)" stroke="var(--palette-violet-primary, var(--primary))" strokeOpacity=".09" strokeWidth="1.5" />
    {[58, 29, 0].map((offset, index) => <g key={offset} transform={`translate(0 ${offset})`} filter={`url(#${id}-shadow)`}>
      <path d="M44 89L44 104Q44 111 53 116L137 165Q146 170 155 165L239 116Q248 111 248 104V89L155 144Q146 149 137 144Z" fill={`url(#${id}-edge)`} />
      <use href={`#${id}-face`} fill={`url(#${id}-${index === 2 ? 'top' : 'glass'})`} stroke="var(--background)" strokeOpacity=".9" strokeWidth="1.2" />
      <path d="M53 101L137 150Q146 155 155 150L239 101" stroke="var(--background)" strokeOpacity=".65" />
      {index === 2 && <path d="M146 58C149 78 159 88 181 96C159 102 150 111 146 131C142 111 132 102 111 96C132 88 142 78 146 58Z" fill={`url(#${id}-spark)`} />}
    </g>)}
  </svg>;
}
