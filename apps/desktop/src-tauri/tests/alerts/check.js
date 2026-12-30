// Real WKWebView, with only the OS notification boundary replaced in native-smoke builds.
{
  const name = 'ruddanNotificationsV1';
  const port = window.webkit?.messageHandlers?.[name];
  if (!local) {
    if (port !== undefined) throw new Error('Remote window got a local notification channel');
    document.title = 'marina-progress:no-remote-alerts';
  } else {
    document.title = 'marina-progress:notification-permission';
    if (!port || window.__marinaDesktop || await port.postMessage({ type: 'notification.status' }) !== 'granted') {
      throw new Error('Missing native notification channel');
    }
    const rejected = async message => {
      try { await port.postMessage(message); } catch { return; }
      throw new Error('Unexpected native response');
    };
    document.title = 'marina-progress:notification-access';
    await rejected({ type: 'notification.request' }); // Hidden windows cannot prompt.
    await rejected({ type: 'diagnostics.save', json: '{}' });
    await rejected({ type: 'notification.status', other: true });
    const notice = { type: 'notify', title: 'Ruddan\nalerts', body: 'Review', tag: 'marina:question', silent: true };
    await rejected({ ...notice, tag: 'other', path: '/inbox' });
    await rejected({ ...notice, title: 'x'.repeat(5000), path: '/inbox' });
    document.title = 'marina-progress:notification-subframe';
    // An empty same-origin frame has a window immediately. srcdoc navigation
    // is denied by the native navigation policy and cannot be awaited here.
    const subframe = document.createElement('iframe');
    document.body.append(subframe);
    const nested = subframe.contentWindow.webkit?.messageHandlers?.[name];
    if (nested) {
      const result = await nested.postMessage({ type: 'notification.status' }).then(
        () => 'allowed', error => String(error),
      );
      if (!result.includes('untrusted-source')) throw new Error('Frame unexpectedly got notification access');
    }
    subframe.remove();

    document.title = 'marina-progress:notification-settings';
    window.location.hash = '/settings/notifications';
    await wait('[data-section=notices]', el => {
      const text = el.closest('section')?.textContent || '';
      return text.includes('macOS') && /已允许|Allowed/.test(text);
    });
    document.title = 'marina-progress:notification-click';
    const check = async (path, expected) => {
      const clicked = new Promise(resolve => {
        window.addEventListener('marina:notification-click', e => resolve(e.detail.path), { once: true });
      });
      if (await port.postMessage({ ...notice, path }) !== true || await clicked !== expected) {
        throw new Error('Incorrect notification destination');
      }
      if (location.hash !== '#' + expected) throw new Error('Notification changed the wrong view');
    };
    await check('/inbox', '/inbox');
    await check('https://example.invalid/', '/notifications');
    window.location.hash = '/settings';
    await wait('[data-dest=privacy]');
    document.title = 'marina-progress:notification-complete';
  }
}
