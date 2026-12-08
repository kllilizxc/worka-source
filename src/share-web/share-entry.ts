export function enterSharedNote(tab: Window) {
  const { location, history } = tab;
  const noteId = decodeURIComponent(location.pathname.slice('/share/'.length));
  const storageKey = `worka:share:${noteId}`;
  let bearer = location.hash.slice(1);
  try {
    const storage = tab.sessionStorage;
    if (bearer) {
      if (storage.getItem(storageKey) !== bearer) {
        storage.removeItem(storageKey + ':draft');
        storage.removeItem(storageKey + ':context');
      }
      storage.setItem(storageKey, bearer);
    } else {
      bearer = storage.getItem(storageKey) ?? '';
    }
  } catch { /* The fragment also works when tab storage is unavailable. */ }
  const clearFragment = () => history.replaceState(null, '', location.pathname);
  if (location.hash) clearFragment();
  tab.addEventListener('hashchange', () => {
    const incoming = location.hash.slice(1);
    if (!incoming) return;
    if (incoming === bearer) {
      clearFragment();
    } else {
      // Restart the iframe and its subscriptions under the incoming grant.
      location.reload();
    }
  });
  return { noteId, storageKey, bearer };
}
