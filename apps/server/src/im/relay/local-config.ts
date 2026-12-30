import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { routesOf, type ReceiverRoute } from './config.ts';
import { uuid } from './protocol.ts';
import { loadSuggestions, writeSuggestions, type Change } from './suggestions.ts';

function readPrivate(path:string) {
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try {
    const stat=fstatSync(fd);
    if (!stat.isFile() || stat.size>1_048_576 || process.platform!=='win32' && (stat.mode&0o077)) {
      throw new Error('配置文件需仅本人可读写。');
    }
    return JSON.parse(readFileSync(fd,'utf8'));
  } finally {closeSync(fd);}
}

export function config(path:string) {
  const input=readPrivate(path);
  const bindings=[...routesOf(input.bindings).values()];
  if (!Number.isInteger(input.port) || input.port<1024 || input.port>65535) throw new Error('端口不正确。');
  return {bindings,port:Number(input.port)};
}

function privateDirectory(directory:string,create:boolean) {
  if (create) mkdirSync(directory,{mode:0o700,recursive:true});
  const stat=lstatSync(directory,{throwIfNoEntry:false});
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (process.platform!=='win32' && ((stat.mode&0o077)!==0 || stat.uid!==process.getuid?.()))) {
    throw new Error('收件目录不可用。');
  }
  return true;
}

/** 快速接入用独立的用户目录，更换解压目录或更新程序不会丢失已有配置。 */
export function managedConfig(directory:string,override?:string) {
  const folder=join(directory,'bindings');
  const bindings:ReceiverRoute[]=[];
  let port:number|undefined;
  if (privateDirectory(directory,false) && privateDirectory(folder,false)) {
    for (const file of readdirSync(folder).sort()) {
      if (!file.endsWith('.json')) continue;
      const id=file.slice(0,-5);
      const data=config(join(folder,file));
      if (!uuid(id) || data.bindings.length!==1 || data.bindings[0]?.id!==id ||
          (port!==undefined && port!==data.port)) throw new Error('请核对机器人配置与端口。');
      port=data.port;
      bindings.push(data.bindings[0]);
    }
    if (bindings.length) {
      loadSuggestions(folder,bindings,readPrivate);
      routesOf(bindings);
    }
  }
  if (override!==undefined) {
    const value=Number(override);
    if (!/^\d{4,5}$/.test(override) || value<1024 || value>65535 || (port!==undefined && port!==value)) {
      throw new Error('请使用已配置的本机端口。');
    }
    port=value;
  }
  return {bindings,port:port??47910};
}

export function saveSuggestions(directory:string,bindings:ReceiverRoute[],change:Change) {
  const folder=join(directory,'bindings');
  if (!privateDirectory(directory,false) || !privateDirectory(folder,false)) throw new Error('配置目录不可用。');
  writeSuggestions(folder,bindings,change,()=>managedConfig(directory).bindings);
}

/** 等到主机确认并通过首次正式握手才保存。错填、检查和取消均不留下待修复的凭据文件。 */
export function pendingBinding(directory:string,port:number,draft:ReceiverRoute,report:(text:string)=>void) {
  routesOf([draft]);
  const folder=join(directory,'bindings');
  privateDirectory(directory,true);
  privateDirectory(folder,true);
  const final=join(folder,draft.id+'.json');
  let saved=false;
  let reported=false;
  return (id:string)=>{
    if (saved || draft.id!==id) return;
    const temp=join(folder,'.'+randomUUID()+'.tmp');
    try {
      privateDirectory(directory,true);
      privateDirectory(folder,true);
      const fd=openSync(temp,'wx',0o600);
      try {
        try {
          writeFileSync(fd,JSON.stringify({port,bindings:[draft]},null,2)+'\n');
          fsyncSync(fd);
        } finally {closeSync(fd);}
        // 原子发布，第二个窗口或同名文件不能覆盖先完成的配置。
        linkSync(temp,final);
        saved=true;
      } finally {unlinkSync(temp);}
    } catch {
      if (!reported) report('未能保存，请保留当前进程并检查用户目录权限与剩余空间。');
      reported=true;
      throw new Error('无法保存收件机配置。');
    }
    report('主机已确认，配置已保存。以后在同一用户下直接启动即可。请保持收件机运行。');
  };
}
