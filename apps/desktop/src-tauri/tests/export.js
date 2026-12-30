// Run only in the isolated WebView test. Return the preview through the page title.
(async function checkDesktopDownload() {
  if (window.checkedDownload) return;
  window.checkedDownload = true;
  const local = __IS_LOCAL__;
  if (window.__TAURI__ !== undefined) throw new Error('Unexpected native API on the page');
  const wait = async (selector, ready = () => true) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const element = document.querySelector(selector);
      if (element && ready(element)) return element;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Element missing');
  };
  /*MACOS_ALERTS*/
  document.title = 'marina-progress:settings';
  (await wait('[data-dest=privacy]')).click();
  await wait('#panel-privacy:not([hidden])');
  const version = '.m-telemetry [data-item="version"] [role="switch"]';
  if (local) {
    (await wait(version + '[aria-checked=false]:enabled')).click();
  }
  await wait(version + '[aria-checked=true]:enabled');
  document.title = 'marina-progress:enabled';
  if (window.__marinaLocalDownloads !== local) throw new Error('Unexpected download capability');
  if (local) {
    (await wait('.m-telemetry__actions button:last-child:enabled')).click();
  } else {
    await wait('.m-telemetry__actions button:last-child:disabled');
    (await wait('.m-telemetry__actions button:first-child:enabled')).click();
  }
  const preview = await wait('.m-telemetry__preview');
  const encoded = encodeURIComponent(preview.textContent);
  window.location.hash = '/diagnostics?panel=export';
  await wait('#panel-export:not([hidden])');
  await wait('.m-diag__facts');
  document.title = 'marina-progress:diagnostics';
  const check = await wait('.m-diag__check input');
  const button = await wait('.m-diag .m-page-head button');
  if (check.checked || check.disabled !== !local || button.disabled !== !local) throw new Error('Unexpected diagnostics defaults');
  if (local) {
    // 即使下方已启用完整路径，顶部快捷导出落盘后也必须保持脱敏。
    const footer = '.m-diag__check + button:enabled';
    const beforeChoice = (await wait(footer)).textContent;
    check.click();
    await wait('.m-diag__check input:checked');
    // 隐藏的 WebView 可暂停绘制。等页面实际切换为完整路径操作，再从顶部导出。
    await wait(footer, element => element.textContent !== beforeChoice);
    document.title = 'marina-progress:quick-export';
    (await wait('.m-diag .m-page-head button:enabled')).click();
    await wait('.m-toast--info');
    if (!check.checked) throw new Error('Quick export lost the separate path choice');
  } else {
    // Even if an older client initiates the download, the native handler must reject it.
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([JSON.stringify({ test: true })], { type: 'application/json' }));
    link.download = 'ruddan-telemetry.json';
    document.body.append(link);
    link.click();
    link.remove();
  }
  // WebKitGTK 的下载也会走导航回调。普通 blob 必须留在当前页面，不能显示为新文档。
  const before = window.location.href;
  const plain = URL.createObjectURL(new Blob(['Navigation probe'], { type: 'text/plain' }));
  window.location.assign(plain);
  await new Promise(resolve => setTimeout(resolve, 500));
  URL.revokeObjectURL(plain);
  if (window.location.href !== before || !document.querySelector('.m-diag__facts')) {
    throw new Error('Export replaced the main document');
  }
  document.title = 'marina-export:' + encoded;
})().catch(() => { document.title = 'marina-failed'; });
