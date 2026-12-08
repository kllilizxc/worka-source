const WORKING_DOTS_CSS = `
[data-worka-working-dots] { display: flex; align-items: center; gap: 7px; }
[data-worka-working-dots] > span {
  width: 5px; height: 5px; border-radius: 50%; background: currentColor;
  animation: worka-dot-hop 1.65s cubic-bezier(.35, 0, .3, 1) infinite both;
}
[data-worka-working-dots] > span:nth-child(2) { animation-delay: .18s; }
[data-worka-working-dots] > span:nth-child(3) { animation-delay: .36s; }
@keyframes worka-dot-hop {
  0%, 48%, 100% { opacity: .32; transform: translateX(-2px) scale(.76); }
  16% { opacity: 1; transform: translateX(3px) scale(1.18); }
  30% { opacity: .7; transform: translateX(1px) scale(.98); }
}
html[data-worka-canvas-motion] [data-worka-working-dots] > span { animation: none; opacity: .65; transform: none; }
@media (prefers-reduced-motion: reduce) {
  [data-worka-working-dots] > span { animation: none; opacity: .65; transform: none; }
}
`;

/** Self-contained so Home also animates without the optional process disclosure. */
export function WorkingDots() {
  return <>
    <style>{WORKING_DOTS_CSS}</style>
    <span data-worka-working-dots="" aria-hidden="true"><span /><span /><span /></span>
  </>;
}
