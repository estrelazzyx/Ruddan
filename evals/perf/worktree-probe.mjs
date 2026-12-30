// 只在临时副本中使用。浏览器走正式 Web 确认弹窗，测试进程再核对文件和分支。
export async function checkWorktreePage(waitFor, calls) {
  const rows = (doc = document) => Array.from(doc.querySelectorAll('.m-wt tbody tr'));
  const buttons = (doc = document) => Array.from(doc.querySelectorAll('.m-wt__action button:enabled'));
  const modal = () => document.querySelector('dialog[open] .m-wt__confirm')?.closest('dialog');
  const selected = () => Array.from(modal()?.querySelectorAll('li .m-wt__path') ?? [], el => el.textContent);
  const click = (button, action = '清理操作') => {
    if (!button || button.disabled) throw new Error('找不到可用的' + action);
    button.click();
  };
  const expected = () => buttons().map(btn => btn.closest('tr').querySelector('.m-wt__path').textContent);
  const own = paths => paths.length > 0 && paths.length === selected().length && paths.every(path => selected().includes(path));
  const archiveCalls = () => calls.filter(c => c.method === 'thread.archive');
  const cleanupCalls = () => calls.filter(c => c.method === 'git.cleanupWorktree');
  const byTitle = title => rows().find(row => row.querySelector('td a')?.textContent === title);
  async function archiveDialog(row, canClean) {
    if (!row) throw new Error('找不到预期的工作树');
    const before = archiveCalls().length;
    const path = row.querySelector('.m-wt__path').textContent;
    const link = row.querySelector('td a');
    click(link, '关联线程链接');
    await waitFor(() => document.querySelector('.m-thread__title')?.textContent === link.textContent &&
      document.querySelector('.m-transcript__wrap[data-sync="live"]'), '从工作树打开关联线程');
    click(document.querySelector('.m-thread__more > summary'), '线程操作菜单');
    // 按钮图标的 SVG 也带有 title，取直接的文字节点以免重复读出标签。
    click(Array.from(document.querySelectorAll('.m-thread__more .m-menu__item')).find(
      item => Array.from(item.childNodes).some(node => node.nodeType === Node.TEXT_NODE &&
        /^(归档|Archive)$/.test(node.textContent.trim()))), '归档按钮');
    const pathInDialog = () => document.querySelector('dialog[open] .m-wt__path');
    await waitFor(() => pathInDialog()?.textContent === path, '归档确认展示当前目录');
    const dialog = pathInDialog().closest('dialog');
    if (!!dialog.querySelector('footer .m-btn--danger') !== canClean || archiveCalls().length !== before) {
      throw new Error('归档确认前已提交，或清理选项与工作树状态不符');
    }
    return dialog;
  }
  await waitFor(() => rows().length === 6 && buttons().length === 4, '六个工作树和四个可清理项');
  if (document.querySelectorAll('.m-wt__block').length !== 2 || rows().some(row =>
    !row.querySelector('.m-wt__path')?.textContent || !row.querySelector('.m-wt__num')?.textContent.match(/[1-9]/))) {
    throw new Error('工作树路径、占用或阻止原因缺失');
  }
  const narrow = document.createElement('iframe');
  narrow.width = '375';
  narrow.height = '740';
  narrow.style.cssText = 'position:fixed;left:0;top:0;border:0';
  narrow.src = '/#/worktrees';
  document.body.append(narrow);
  try {
    await waitFor(() => rows(narrow.contentDocument).length === 6 && buttons(narrow.contentDocument).length === 4, '窄屏工作树列表');
    const root = narrow.contentDocument.documentElement;
    const wrap = narrow.contentDocument.querySelector('.m-wt__wrap');
    if (root.clientWidth !== 375 || root.scrollWidth > root.clientWidth || wrap.scrollWidth > wrap.clientWidth) {
      throw new Error('375 像素工作树页出现横向溢出');
    }
  } finally { narrow.remove(); }

  click(document.querySelector('.m-wt__tools .m-btn--primary'));
  await waitFor(() => own(expected()), '批量确认只包含可清理项');
  click(modal().querySelector('footer button:first-child'));
  await waitFor(() => !modal(), '取消批量清理');
  if (buttons().length !== 4) throw new Error('取消后仍触发了清理');
  const cancelled = await archiveDialog(byTitle('核对文档'), true);
  click(cancelled.querySelector('footer button:first-child'), '取消归档按钮');
  await waitFor(() => !cancelled.open, '取消归档');
  location.hash = '#/worktrees';
  await waitFor(() => rows().length === 6 && buttons().length === 4, '取消归档后保留全部目录');
  if (archiveCalls().length || cleanupCalls().length) throw new Error('取消后仍触发了归档或清理');
  const remove = await archiveDialog(byTitle('核对文档'), true);
  click(remove.querySelector('footer .m-btn--danger'), '归档并清理按钮');
  await waitFor(() => cleanupCalls().some(call => call.ok) &&
    /工作树已清理|worktree was removed/.test(document.querySelector('.m-composer__hint')?.textContent) &&
    !document.querySelector('.m-composer__textarea'), '归档清理后仅允许查看对话');
  if (archiveCalls().length !== 1 || !archiveCalls()[0].ok || cleanupCalls().length !== 1) {
    throw new Error('归档并清理请求次数异常');
  }
  location.hash = '#/worktrees';
  await waitFor(() => rows().length === 5 && buttons().length === 3 && !byTitle('核对文档') &&
    byTitle('归档后再清理'), '归档清理后仍能管理此前保留的目录');
  const one = expected()[0];
  click(buttons()[0]);
  await waitFor(() => own([one]), '单个工作树确认');
  click(modal().querySelector('footer .m-btn--danger'));
  await waitFor(() => rows().length === 4 && buttons().length === 2 && !expected().includes(one), '单项清理刷新');
  const remaining = expected();
  click(document.querySelector('.m-wt__tools .m-btn--primary'));
  await waitFor(() => own(remaining), '核对余下的工作树路径');
  click(modal().querySelector('footer .m-btn--danger'));
  await waitFor(() => rows().length === 2 && document.querySelectorAll('.m-wt__block').length === 2 &&
    !document.querySelector('.m-wt__action button'), '清理后保留受保护项');
  const keep = await archiveDialog(byTitle('保留本地文件'), false);
  click(Array.from(keep.querySelectorAll('footer button')).find(btn => /保留工作树|keep the worktree/.test(btn.textContent)), '保留目录按钮');
  await waitFor(() => archiveCalls().length === 2 && archiveCalls().every(call => call.ok) &&
    /取消归档|Unarchive/.test(document.querySelector('.m-thread__more')?.textContent), '保留目录并完成归档');
  if (cleanupCalls().length !== 4 || cleanupCalls().some(call => !call.ok)) throw new Error('清理请求次数异常');
  return { listed: 6, cancelled: 4, single: 1, batch: 2, retained: 2, narrowWidth: 375,
    archiveCancelled: 1, archiveKept: 1, archiveCleaned: 1 };
}
