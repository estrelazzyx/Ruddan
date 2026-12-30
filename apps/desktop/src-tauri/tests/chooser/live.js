// Check access from a real loopback service page without relying on anything in its UI.
(async () => {
  const draft = document.createElement('textarea');
  draft.hidden = true;
  draft.id = 'draft-marker';
  draft.value = 'temporary unsent message';
  document.body.append(draft);
  if (!window.__TAURI_INTERNALS__?.invoke) {
    draft.dataset.scoped = 'ok';
    document.title = 'ruddan-check-ready';
    return;
  }
  try {
    await window.__TAURI_INTERNALS__.invoke('connection_settings');
    draft.dataset.scoped = 'unexpected';
    document.title = 'ruddan-check-lost';
  } catch {
    draft.dataset.scoped = 'ok';
    document.title = 'ruddan-check-ready';
  }
})();
