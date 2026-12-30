import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 统一安装前 @marina/ui 不一定链接进 node_modules，所以直接指向源码入口（与 tsconfig 的 paths 一致）。
const uiSource = fileURLToPath(new URL('../../packages/ui/src/', import.meta.url));

export default defineConfig({
  plugins: [react(), {
    name: 'marina-offline-shell',
    apply: 'build',
    enforce: 'post',
    generateBundle(_, bundle) {
      const index = bundle['index.html'];
      if (index?.type !== 'asset') throw new Error('找不到离线入口');
      const html = String(index.source);
      const files = [...html.matchAll(/(?:src|href)="(\/assets\/[\w.-]+\.(?:js|css))"/g)].map(match => match[1]);
      if (!files.length) throw new Error('找不到离线资源');
      const digest = createHash('sha256').update(html);
      // 主机断线时仍可查看其他已连接环境的规则、通知、变更和模型菜单。
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk' || !['ToolContent', 'TaskPanel', 'RaceWorkspace', 'MessageFind', 'ChatRoleChoices', 'IssuePicker', 'CommandPalette', 'DispatchPage', 'NotificationCenter', 'NotificationOptions', 'DiagnosticsPage', 'EnvironmentRules', 'SettingsPanels', 'BotSettings', 'TriggerSettings', 'ReviewPage', 'ReviewQueuePage', 'ThreadListPage', 'ProviderSwitchDialog', 'ModelPicker', 'PairingPage', 'WorktreesPage', 'ThreadBoard'].includes(chunk.name)) continue;
        for (const name of [chunk.fileName, ...chunk.imports, ...(chunk.viteMetadata?.importedCss ?? [])]) {
          if (!files.includes('/' + name)) files.push('/' + name);
        }
      }
      digest.update(JSON.stringify(files));
      for (const file of ['/manifest.webmanifest', '/marina-192.png', '/marina-512.png']) {
        digest.update(readFileSync(new URL('./public' + file, import.meta.url)));
        files.push(file);
      }
      const version = digest.digest('hex').slice(0, 16);
      const worker = readFileSync(new URL('./offline-worker.js', import.meta.url), 'utf8');
      this.emitFile({ type: 'asset', fileName: 'marina-sw.js',
        source: worker.replace('__MARINA_SHELL__', () => JSON.stringify({ version, html, files })) });
    },
  }],
  resolve: {
    alias: [
      { find: /^@marina\/ui$/, replacement: `${uiSource}index.tsx` },
      { find: /^@marina\/ui\/(.+)$/, replacement: `${uiSource}$1` },
    ],
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: { '/rpc': { target: 'ws://127.0.0.1:47100', ws: true, changeOrigin: true } },
  },
  build: {
    target: 'es2022',
    // 页面代码变化时仍能复用 React。入口 HTML 的 modulepreload 链接也会纳入离线缓存。
    rollupOptions: { output: { manualChunks: { react: ['react', 'react-dom/client', 'react/jsx-runtime'] } } },
    sourcemap: false,
  },
});
