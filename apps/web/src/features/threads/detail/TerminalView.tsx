/**
 * 一个终端视图：宿主终端或智能体所在的终端（FR-TRM-01、02、03）。
 * 输出从独立的终端通道来，不在线程的事件流里；键盘输入原样送回去。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useEffect, useRef, type JSX } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { readDeviceSettings, useDeviceSettings, type DeviceSettings } from '../../../lib/deviceSettings.ts';
import { useTransport } from '../../../app/transport.tsx';
import type { TerminalSession } from '../../../lib/transport.ts';
import { createUtf8StreamDecoder, decodeBase64 } from '../shared/bytes.ts';
import { toTransportError } from '../shared/hooks.ts';
import { listenForDirectText } from './direct-input.ts';

export interface TerminalViewProps {
  threadId: string;
  session: TerminalSession;
  terminalId?: string;
  label: string;
}

/** 颜色跟着页面主题走：从设计令牌里读，读不到时用兜底值。 */
function readToken(name: string, fallback: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

function display(prefs: DeviceSettings) {
  const tint = prefs.terminalTheme;
  const background = tint === 'dark' ? '#131a20' : tint === 'light' ? '#f6f8fa' : readToken('--m-bg-sunken', '#0b0d10');
  const foreground = tint === 'dark' ? '#e2e9ef' : tint === 'light' ? '#19262d' : readToken('--m-fg', '#e6e8ec');
  return {
    fontSize: prefs.terminalFontSize, lineHeight: prefs.terminalLineHeight, scrollback: prefs.terminalScrollback,
    cursorStyle: prefs.terminalCursor, cursorBlink: prefs.terminalBlink,
    theme: { background, foreground, cursor: foreground, cursorAccent: background,
      selectionBackground: readToken('--m-accent', '#2f5fe0') },
  };
}

export function TerminalView(props: TerminalViewProps): JSX.Element {
  const prefs = useDeviceSettings();
  const apply = useRef<(prefs: DeviceSettings) => void>(undefined);
  const transport = useTransport();
  const host = useRef<HTMLDivElement>(null);
  const { threadId, session } = props;

  useEffect(() => {
    const el = host.current;
    if (!el) return;

    let disposed = false;
    const instance = new Terminal({
      ...display(readDeviceSettings()),
      fontFamily: "ui-monospace, 'SF Mono', Menlo, Consolas, monospace",
      screenReaderMode: true,
    });
    const fit = new FitAddon();
    instance.loadAddon(fit);
    instance.open(el);

    const fitSoon = (): void => {
      window.requestAnimationFrame(() => {
        try {
          if (!disposed && el.clientWidth && el.clientHeight) fit.fit();
        } catch {
          // 容器还没布局好（比如面板还没展开），等尺寸变化时再适配。
        }
      });
    };
    // 打开前按实际栏宽排版，避免首行先以 80 列回显、再因 Shell 收到 resize 而重复显示。
    if (el.clientWidth && el.clientHeight) fit.fit();
    else fitSoon();

    // 原地改渲染选项，不能因字号、光标或配色变化而重新连接到 Shell。
    apply.current = value => {
      instance.options = display(value);
      fitSoon();
    };
    const theme = new MutationObserver(() => apply.current?.(readDeviceSettings()));
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    // 一帧可能切在多字节字符中间，所以带状态地解码。
    let decoder = createUtf8StreamDecoder();

    // 先订阅、后打开：内存打桩会在“打开”的同一次调用里就把第一帧推回来，订阅晚一步就会漏掉。
    const unsubscribe = transport.subscribe((event) => {
      if (event.type !== 'terminal.output' || event.threadId !== threadId || event.session !== session) return;
      if (event.reset) { instance.reset(); decoder = createUtf8StreamDecoder(); }
      const text = decoder(decodeBase64(event.dataBase64));
      if (event.reset || !el.hasAttribute('data-output')) el.toggleAttribute('data-output', !!text.trim());
      instance.write(text);
    });

    // 打开会话：之前的输出会补发过来。
    void transport.call('terminal.open', { threadId, session, ...(props.terminalId ? { terminalId: props.terminalId } : {}) }).then(() => {
      if (disposed || session !== 'user') return;
      const active = document.activeElement;
      if (readDeviceSettings().terminalFocus && (!active || active === document.body ||
          !active.matches('textarea,input,[contenteditable=true]'))) instance.focus();
      void transport.call('terminal.resize', { threadId, session, cols: instance.cols, rows: instance.rows }).catch(() => {});
    }).catch((error: unknown) => {
      if (disposed) return;
      el.toggleAttribute('data-output', true);
      instance.writeln(`\u001b[31m${toTransportError(error).message}\u001b[0m\r\n`);
    });

    const dataSub = instance.onData((data) => {
      void transport.call('terminal.input', { threadId, session, data }).catch((error: unknown) => {
        instance.writeln(`\r\n${toTransportError(error).message}`);
      });
    });
    const stopText = instance.textarea && instance.options.screenReaderMode
      ? listenForDirectText(instance.textarea, text => instance.input(text)) : undefined;
    const resizeSub = instance.onResize(({ cols, rows }) => {
      void transport.call('terminal.resize', { threadId, session, cols, rows }).catch(() => undefined);
    });
    const observer = new ResizeObserver(fitSoon);
    observer.observe(el);

    return () => {
      disposed = true;
      el.removeAttribute('data-output');
      observer.disconnect();
      theme.disconnect();
      apply.current = undefined;
      unsubscribe();
      stopText?.();
      dataSub.dispose();
      resizeSub.dispose();
      transport.releaseTerminal?.(threadId, session);
      instance.dispose();
    };
  }, [transport, threadId, session, props.terminalId]);

  useEffect(() => { apply.current?.(prefs); }, [prefs]);

  return (
    <div className="m-term">
      <div ref={host} role="region" aria-label={props.label} />
    </div>
  );
}
