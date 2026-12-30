(async () => {
  if (window.checkedConnections) return;
  window.checkedConnections = true;
  const step = __STEP__;
  const url = __URL__;
  const byId = id => document.getElementById(id);
  const stage = label => { document.title = 'ruddan-check-' + label; };
  const expect = (condition, detail) => { if (!condition) throw new Error(detail); };
  async function waitFor(condition) {
    for (let attempt = 0; attempt < 130; attempt++) {
      if (condition()) return;
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    throw new Error('timeout');
  }

  stage(step);
  await waitFor(() => !byId('choices').disabled || byId('status').hasAttribute('data-error'));
  expect(!byId('choices').disabled, 'bridge');
  const before = document.documentElement.lang;
  byId('language').click();
  expect(document.documentElement.lang !== before, 'language');
  const next = value => {
    byId('next').value = value;
    byId('next').dispatchEvent(new Event('change', { bubbles: true }));
  };
  const fill = value => {
    byId('remote').click();
    byId('address').value = value;
    byId('address').dispatchEvent(new Event('input', { bubbles: true }));
  };
  expect(byId('save').disabled && !byId('open').disabled, 'initial');
  expect(!document.documentElement.scrollWidth || document.documentElement.scrollWidth <= window.innerWidth + 1, 'layout');
  if (step === 'first') {
    expect(byId('local').checked, 'default');
    for (const bad of ['invalid', 'https://u:p@example.org', 'http://127.0.0.1:0', url + '/#pair=demo']) {
      fill(bad);
      byId('open').click();
      expect(byId('address').getAttribute('aria-invalid') === 'true', 'validation');
    }
    stage('save-remote');
    fill(url + '/#/threads/demo?item=123');
    expect(!byId('use-host').hidden, 'recover');
    byId('use-host').click();
    expect(byId('address').value === url, 'discard-route');
    next('remember');
  } else if (step === 'restore') {
    expect(byId('remote').checked && byId('address').value === url, 'remembered');
    next('ask');
  } else if (step === 'return' || step === 'second') {
    const windows = byId('sessions');
    expect(windows.options.length === 2, 'one-existing');
    windows.value = '0';
    windows.dispatchEvent(new Event('change', { bubbles: true }));
    expect(byId('remote').checked && byId('address').value === url, 'switch');
    if (step === 'second') fill(url + '/index.html');
    stage('open-selection');
    byId('open').click();
    await waitFor(() => byId('status').hasAttribute('data-error'));
    throw new Error('open-rejected');
  } else if (step === 'ask') {
    fill(url);
    stage('opening');
    byId('open').click();
    return;
  } else {
    expect(byId('summary').hasAttribute('data-error'), 'damaged');
    byId('local').click();
    next('remember');
  }
  byId('save').click();
  await waitFor(() => !byId('choices').disabled && !!byId('status').textContent);
  expect(!byId('status').hasAttribute('data-error'), 'save');
  expect(byId('save').disabled && byId('next').value === 'keep', 'reset');
  expect(!byId('summary').hasAttribute('data-error'), 'summary');
  stage('ok');
})().catch(error => {
  document.title = 'ruddan-check-' + error.message;
  setTimeout(() => { document.title = 'ruddan-check-failed'; }, 100);
});
