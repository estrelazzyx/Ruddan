/**
 * Web 入口。
 *
 * 相对路径 import 一律带扩展名。
 */
import { StrictMode, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import '@marina/ui/tokens.css';
import './app/app.css';
import { App } from './app/App.tsx';

const container = document.getElementById('root');
if (!container) throw new Error('index.html 里缺少 #root 挂载点');

createRoot(container).render(
  createElement(
    StrictMode,
    null,
    createElement(App),
  ),
);
