/** 仅构建独立收件机。复用工作区 Vite，不读取用户配置，也不打包执行主机或外部依赖。 */
import { writeFile } from 'node:fs/promises';
import { createRequire, isBuiltin } from 'node:module';
import { relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));

export async function buildReceiver() {
  const { build }=await import(pathToFileURL(createRequire(new URL('../apps/web/package.json',import.meta.url)).resolve('vite')).href);
  const result=await build({
    root,configFile:false,envDir:false,publicDir:false,logLevel:'error',
    ssr:{noExternal:true},
    build:{
      ssr:resolve(root,'apps/server/src/im/relay/main.ts'),
      target:'node24',write:false,minify:false,sourcemap:false,reportCompressedSize:false,
      rollupOptions:{external:id=>id.startsWith('node:'),output:{format:'es',inlineDynamicImports:true}},
    },
  });
  const files=[result].flat().flatMap(item=>item.output);
  const entry=files[0];
  if (files.length!==1 || entry?.type!=='chunk' || !entry.isEntry ||
      entry.imports.some(name=>!isBuiltin(name)) || entry.dynamicImports.length ||
      Object.keys(entry.modules).some(id=>!/^(?:packages\/im-gateway\/src|apps\/server\/src\/im)\//.test(
        relative(root,id).replaceAll('\\','/')))) {
    throw new Error('收件机应只打包平台适配和收件逻辑，运行时只能依赖 Node.js 内置模块。');
  }
  return entry.code;
}

if (import.meta.main) {
  const [out,...extra]=process.argv.slice(2);
  if (!out || extra.length || !out.endsWith('.mjs')) {
    console.error('用法  node scripts/build-im-receiver.mjs <新文件.mjs>');
    process.exitCode=2;
  } else {
    const code=await buildReceiver();
    await writeFile(resolve(out),code,{flag:'wx'});
    console.log('已生成 Ruddan 自托管收件机，共 '+Buffer.byteLength(code)+' 字节。');
  }
}
