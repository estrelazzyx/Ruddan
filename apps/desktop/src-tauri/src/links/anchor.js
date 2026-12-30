// Only the top frame of the current service can request a preview. No external
// address is ever put on the custom navigation, the wire or the history stack.
(() => {
  if (window !== window.top) return;
  let pending = null;
  Object.defineProperty(window, '__ruddanTakeLink', {
    value() {
      const item = pending;
      pending = null;
      return item && performance.now() - item.time < 5000 ? item.url : null;
    },
  });
  const click = event => {
    if (!event.isTrusted || event.defaultPrevented || event.button > 1) return;
    const anchor = event.composedPath().find(node => node instanceof HTMLAnchorElement);
    if (!anchor || anchor.hasAttribute('download') || anchor.target.toLowerCase() !== '_blank') return;
    if (!['http:', 'https:'].includes(anchor.protocol) || !anchor.hostname ||
        anchor.username || anchor.password || anchor.port === '0' || anchor.href.length > 4096) return;
    event.preventDefault();
    if (pending && performance.now() - pending.time < 5000) return;
    pending = { url: anchor.href, time: performance.now() };
    // The desktop navigation guard cancels this exact signal before loading it.
    location.assign('ruddan-link://review/');
  };
  window.addEventListener('click', click);
  window.addEventListener('auxclick', click);
})();
