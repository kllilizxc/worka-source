/** Keep renderer selection aligned with the existing mobile card-list CSS. */
const query = '(max-width: 768px)';

export const narrowDesktop = {
  matches: () => typeof window !== 'undefined' && window.matchMedia(query).matches,
  subscribe(listener: () => void) {
    const media = window.matchMedia(query);
    media.addEventListener('change', listener);
    return () => media.removeEventListener('change', listener);
  },
};
