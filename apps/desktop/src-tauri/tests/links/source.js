// The fixture uses a hidden WKWebView, WebView2 or GTK window. Nothing leaves loopback.
(async () => {
  try {
    if (window.__TAURI_INTERNALS__?.invoke) {
      for (const [method, args] of [['link_details', {}], ['resolve_link', { open: true }]]) {
        const accepted = await window.__TAURI_INTERNALS__.invoke(method, args).then(() => true, () => false);
        if (accepted) throw new Error('Unexpected service access');
      }
    }
    const draft = document.createElement('textarea');
    draft.hidden = true;
    draft.id = 'link-draft';
    draft.value = 'keep the parent draft';
    const link = document.createElement('a');
    link.hidden = true;
    link.id = 'review-issue';
    link.href = 'http://127.0.0.1:9/repo/pull/17?view=diff&part=2#files';
    link.textContent = 'Review changes';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    document.body.append(draft, link);
    link.click();
  } catch { document.title = 'ruddan-link-test-failed'; }
})();
