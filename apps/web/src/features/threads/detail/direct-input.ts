/**
 * xterm 启用屏幕阅读器后会忽略只有 input 的直接文本输入。让键盘、粘贴和输入法
 * 仍由 xterm 自己处理，只转交没有对应按键或组合事件的 insertText。
 */
export function listenForDirectText(area: EventTarget, send: (text: string) => void): () => void {
  const events = new AbortController();
  const options = { signal: events.signal };
  let composing = false;
  let handled = false;
  let reset: ReturnType<typeof setTimeout> | undefined;
  function clear() {
    clearTimeout(reset);
    handled = false;
  }
  function nativeInput() {
    clear();
    handled = true;
    // xterm 也会在 compositionend 和键码 229 后的下一次任务里读取文本框。
    reset = setTimeout(clear, 0);
  }
  area.addEventListener('keydown', nativeInput, options);
  area.addEventListener('keypress', nativeInput, options);
  area.addEventListener('paste', nativeInput, options);
  area.addEventListener('compositionstart', () => { composing = true; }, options);
  area.addEventListener('compositionend', () => { composing = false; nativeInput(); }, options);
  area.addEventListener('blur', () => { composing = false; clear(); }, options);
  area.addEventListener('input', event => {
    const { data, inputType, isComposing } = event as InputEvent;
    if (!handled && !composing && !isComposing && inputType === 'insertText' && data) send(data);
  }, options);
  return () => { clear(); events.abort(); };
}
