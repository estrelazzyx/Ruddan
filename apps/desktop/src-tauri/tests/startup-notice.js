// 只注入隐藏的原生验收窗口。正式启动页没有页面脚本、表单或外部资源。
(() => {
  const mode = '__MODE__';
  const shown = [...document.querySelectorAll('main section')].filter(section => section.offsetHeight > 0);
  const expected = mode === 'local' ? 'ruddan doctor' : '--url https://ruddan.example.org';
  const valid = shown.length === 1 && shown[0].id === mode &&
    shown[0].querySelector('pre code')?.textContent === expected &&
    !document.querySelector('[src], [href], form') &&
    !document.body.innerText.includes('invalid-remote-input');
  document.title = valid ? 'marina-notice-ok' : 'marina-notice-failed';
})();
