(() => {
  'use strict';
  const at = id => document.getElementById(id);
  const address = at('address');
  const status = at('status');
  const open = at('open');
  const copy = at('copy');
  const cancel = at('cancel');
  const language = at('language');
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
  const words = Array.from(document.querySelectorAll('[data-en]'), node => [node, node.textContent]);
  let english = !/^zh\b/i.test(navigator.language || 'zh');
  let message = '';
  let busy = false;

  function render() {
    document.documentElement.lang = english ? 'en' : 'zh-CN';
    document.title = english ? 'Ruddan · Open link' : 'Ruddan · 打开网页';
    for (const [node, text] of words) node.textContent = english ? node.dataset.en : text;
    if (message === 'lost' && !address.value) {
      document.querySelector('h1').textContent = english ? 'Link unavailable' : '链接已失效';
      for (const id of ['destination', 'from', 'copy', 'open', 'hint']) at(id).hidden = true;
      cancel.textContent = english ? 'Close' : '关闭';
    }
    language.textContent = english ? '中文' : 'English';
    language.lang = english ? 'zh-CN' : 'en';
    address.setAttribute('aria-label', english ? 'Full address' : '完整网址');
    const messages = {
      copied: ['链接已复制。', 'Link copied.'],
      manual: ['已选中网址，请使用系统复制快捷键。', 'Address selected. Use your copy shortcut.'],
      lost: ['请关闭此窗口，在原对话中重新点击链接。', 'Close this window and click the link again in the conversation.'],
      failed: ['无法启动浏览器，请复制链接。', 'Could not start the browser. Copy the link instead.'],
    };
    status.textContent = message ? messages[message][english ? 1 : 0] : '';
    status.toggleAttribute('data-error', message === 'lost' || message === 'failed');
  }

  async function resolve(accept) {
    if (busy || (accept && open.disabled)) return;
    busy = true;
    cancel.disabled = open.disabled = true;
    try { await invoke('resolve_link', { open: accept }); }
    catch (error) {
      busy = cancel.disabled = false;
      message = error === 'open-failed' ? 'failed' : 'lost';
      render();
    }
  }
  language.onclick = () => { english = !english; render(); };
  copy.onclick = async () => {
    if (!address.value) return;
    try {
      await navigator.clipboard.writeText(address.value);
      message = 'copied';
    } catch {
      address.focus();
      address.select();
      message = 'manual';
    }
    render();
  };
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) { event.preventDefault(); void resolve(false); }
  });
  cancel.onclick = () => void resolve(false);
  open.onclick = () => void resolve(true);
  render();
  (async () => {
    try {
      const details = await invoke('link_details');
      const target = new URL(details.address);
      if (busy) return;
      at('source').textContent = details.origin;
      at('source').title = details.origin;
      document.body.toggleAttribute('data-long-host', target.origin.length > 42);
      at('host').textContent = target.origin;
      address.value = details.address;
      copy.disabled = open.disabled = false;
    } catch { message = 'lost'; render(); }
  })();
})();
