/** Shared Worka brand mark used by the desktop and update list. */
export function WorkaMark({ size = 22 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <rect x="4.5" y="4.5" width="7" height="15" rx="2.5" transform="rotate(-15 8 12)" fill="currentColor" opacity="0.5" />
    <rect x="12.5" y="4.5" width="7.5" height="15" rx="2.5" transform="rotate(15 16.2 12)" fill="var(--primary)" />
    <circle cx="16.5" cy="15.5" r="1.3" fill="#ffffff" />
  </svg>;
}
