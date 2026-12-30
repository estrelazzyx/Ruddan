// Bundled only in the desktop client. No network requests, persistent Web storage or remote scripts.
(() => {
  'use strict';
  const byId = id => document.getElementById(id);
  const address = byId('address');
  const next = byId('next');
  const sessions = byId('sessions');
  const status = byId('status');
  const summary = byId('summary');
  const remote = byId('remote');
  const local = byId('local');
  const lang = byId('language');
  const fixed = Array.from(document.querySelectorAll('[data-en]'), item => [item, item.textContent]);
  let english = !/^zh\b/i.test(navigator.language || 'zh');
  let settings;
  let busy = false;
  let message = '';
  const say = (zh, en) => english ? en : zh;

  function feedback(code) {
    message = code;
    const copy = {
      'invalid-address': say('请输入完整的 HTTP 或 HTTPS 地址，去掉账号、密码、查询和片段。', 'Use a complete HTTP or HTTPS address without credentials, query or fragment.'),
      'opened-not-saved': say('窗口已打开，但启动方式未保存。请检查配置目录的写入权限。', 'The window opened, but startup settings could not be saved. Check directory permissions.'),
      'save-failed': say('未能保存。请检查配置目录的写入权限。', 'Could not save the setting. Check directory permissions.'),
      'window-failed': say('窗口未能打开，请重试。', 'Could not open the window. Try again.'),
      'local-failed': say('本机服务启动失败。请检查安装目录或运行 ruddan doctor。', 'The local service could not start. Check the installation or run ruddan doctor.'),
      'busy': say('正在处理上一次选择，请稍后再试。', 'Finishing the previous request. Try again in a moment.'),
      'saved': say('启动方式已保存。当前窗口保持不变。', 'Startup setting saved. Your windows are unchanged.'),
      'working': say('正在打开环境…', 'Opening the environment…'),
    };
    status.textContent = code ? copy[code] || say('无法读取桌面设置，请重新打开选择窗口。', 'Desktop settings are unavailable. Reopen this window.') : '';
    status.toggleAttribute('data-error', !!code && !['saved', 'working'].includes(code));
    if (code === 'invalid-address') address.setAttribute('aria-invalid', 'true');
    else address.removeAttribute('aria-invalid');
  }

  function cleanAddress(input = address.value) {
    const raw = input.trim();
    try {
      const url = new URL(raw);
      if (!/^https?:\/\/[^/?#\\]/i.test(raw) || /[\s?#\\]/.test(raw) || raw.split('/')[2].includes('@') ||
          url.username || url.password || url.port === '0' || url.href.length > 4096) return '';
      return url.href.replace(/\/+$/, '');
    } catch {
      return '';
    }
  }

  function withoutRoute() {
    const hash = address.value.indexOf('#/');
    return hash > 0 ? cleanAddress(address.value.slice(0, hash)) : '';
  }

  function sync() {
    const enabled = !!settings && !busy;
    byId('choices').disabled = !enabled;
    byId('host-fields').hidden = !remote.checked;
    byId('local-fields').hidden = remote.checked;
    byId('save').disabled = !enabled || next.value === 'keep';
    byId('open').disabled = !enabled;
    if (!settings) return;
    byId('use-host').hidden = !withoutRoute();
    const value = cleanAddress();
    const match = settings.sessions.findIndex(host => remote.checked ? !host.local && host.url === value : host.local);
    sessions.selectedIndex = match + 1;
    byId('open').textContent = match >= 0 ? say('回到窗口', 'Go to window') :
      settings.sessions.length ? say('打开新窗口', 'Open window') : say('打开', 'Open');
    byId('next-hint').textContent = next.value === 'keep' ?
      (settings.sessions.length ? say('保留当前窗口和未发送的内容。', 'Your open windows and drafts will stay in place.') : '') :
      remote.checked && next.value === 'remember' ?
        say('仅在此设备保存主机地址。请勿在路径里填写密钥。', 'Only the address is saved on this device. Keep secrets out of the path.') :
        settings.preference?.mode === 'remote' ? say('保存后会移除之前记住的主机地址。', 'Saving removes the previous startup address.') : '';
  }

  function render() {
    document.documentElement.lang = english ? 'en' : 'zh-CN';
    lang.lang = english ? 'zh-CN' : 'en';
    lang.textContent = english ? '中文' : 'English';
    fixed.forEach(([element, zh]) => { element.textContent = say(zh, element.dataset.en); });
    feedback(message);
    if (settings) {
      const { preference, sessions: open } = settings;
      const current = preference?.mode === 'remote' ? preference.url : say('本机环境', 'This computer');
      summary.toggleAttribute('data-error', !preference);
      summary.textContent = preference ? (preference.mode === 'ask' ? say('启动时每次询问', 'Ask on every launch') :
        say('启动时打开 ', 'Opens on startup · ') + current) :
        say('无法读取原设置。请重新选择环境，确认后再打开。', 'Could not read your startup setting. Choose an environment to continue.');
      const active = open.find(host => host.local);
      byId('local-help').hidden = !!active;
      byId('local-url').hidden = !active;
      byId('local-address').value = active?.url || '';
      byId('local-detail').textContent = active ? say('服务已打开。关闭窗口后仍会继续运行。', 'Running. The service stays on when you close the window.') :
        say('复用本机服务，尚未运行时自动启动。', 'Reuse the local service or start it if needed.');
      byId('opened').hidden = !open.length;
      sessions.replaceChildren(new Option(say('选择已打开的窗口', 'Choose a window'), ''));
      open.forEach((host, index) => {
        const name = host.local ? say('本机 · ', 'Local · ') + host.url : host.url;
        sessions.add(new Option(name, String(index)));
      });
    }
    sync();
  }

  function choose(host) {
    local.checked = !!host.local;
    remote.checked = !host.local;
    if (!host.local) address.value = host.url;
    feedback('');
    sync();
  }

  async function read(first) {
    settings = await window.__TAURI_INTERNALS__.invoke('connection_settings');
    if (first && settings.sessions.length === 1) choose(settings.sessions[0]);
    else if (first && settings.preference?.mode === 'remote') choose(settings.preference);
    next.value = 'keep';
    render();
  }

  async function submit(open) {
    if (busy || !settings || (!open && next.value === 'keep')) return;
    const url = cleanAddress();
    if (remote.checked && !url && (open || next.value !== 'ask')) {
      feedback('invalid-address');
      address.focus();
      return;
    }
    const choice = remote.checked ? { mode: 'remote', url } : { mode: 'local' };
    const request = { open, choice, next: next.value };
    busy = true;
    sync();
    feedback(open ? 'working' : '');
    try {
      await window.__TAURI_INTERNALS__.invoke('apply_connection', { request });
      if (open) return;
      await read(false);
      feedback('saved');
    } catch (error) {
      feedback(typeof error === 'string' ? error : 'unavailable');
    } finally {
      busy = false;
      sync();
      if (status.textContent) status.scrollIntoView({ block: 'nearest' });
    }
  }

  lang.addEventListener('click', () => { english = !english; render(); });
  byId('choices').addEventListener('change', event => {
    if (event.target === sessions && sessions.value !== '') choose(settings.sessions[Number(sessions.value)]);
    feedback('');
    sync();
    if (event.target === remote && remote.checked && !address.value && event.isTrusted) {
      // Keep arrow-key navigation in the radio group. A pointer click can go straight to typing.
      if (!remote.matches(':focus-visible')) address.focus();
    }
  });
  byId('use-host').addEventListener('click', () => {
    const clean = withoutRoute();
    if (clean) {
      address.value = clean;
      feedback('');
      sync();
      address.focus();
    }
  });
  byId('local-address').addEventListener('click', event => event.target.select());
  address.addEventListener('input', () => { feedback(''); sync(); });
  document.querySelector('form').addEventListener('submit', event => { event.preventDefault(); submit(true); });
  byId('save').addEventListener('click', () => submit(false));
  render();
  read(true).catch(() => feedback('unavailable'));
})();
