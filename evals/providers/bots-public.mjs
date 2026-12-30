import assert from 'node:assert/strict';
import { until } from '../../tests/e2e/chrome.mjs';

export async function publicCheck({page,host,bot,post,topic,width,deliveries,fit,snapshot}) {
  const start=deliveries.length;
  const calls=host.claude.sessions.length;
  const origin='https://hooks.example.org';
  const address='[data-webhook-origin]';
  const target=origin+bot.callbackPath;
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.__callback=text;}}}));
  const set=async value=>{
    await page.evaluate(s=>document.querySelector(s).select(),address);
    await page.fill(address,value);
  };
  for (const bad of [origin+'/api/im/?token=sample',origin+':9443']) {
    await set(bad);
    await page.visible(address+'[aria-invalid=true]');
    assert.equal(await page.evaluate(()=>document.querySelector('[data-webhook-url]')),null);
    if (bad.includes('9443')) await page.visible('[data-webhook-port]');
  }
  await set(origin);
  await page.visible('[data-webhook-url]');
  await page.click('[data-copy-callback=url]');
  await until(()=>page.evaluate(v=>window.__callback===v,target),'复制公网回调地址');
  await page.click('.m-bots__public summary');
  await page.click('[data-copy-callback=config]');
  const cfg=await page.evaluate(()=>window.__callback);
  assert.ok(cfg.includes('header_up Host 127.0.0.1:'+host.app.getStatus().port));
  assert.ok(cfg.includes('path '+bot.callbackPath+'\n'));
  assert.doesNotMatch(cfg,/im-receiver|Bearer|\*|:47910/);
  assert.equal(deliveries.length,start);
  assert.equal((await host.call('im.list',{})).bindings[0].revision,bot.revision);
  await page.evaluate(()=>document.querySelector('[data-webhook-url]').scrollIntoView({block:'center'}));
  await fit();
  await snapshot('bots-url-'+width);
  await page.click('.m-bots__public summary');
  const text=await page.evaluate(()=>document.querySelector('[data-webhook-help]').textContent);
  assert.equal(text,'/ruddan help');
  const help={update_id:90,message:{from:{id:17},chat:{id:123},...topic,text}};
  for(let i=0;i<2;i++) assert.equal((await post(help)).status,200);
  await page.wait(()=>!/(暂无回执|No receipt)/.test(document.querySelector('[data-webhook-progress]')?.innerText??'No receipt'),'接入收发回执');
  await page.visible('[data-webhook-url]');
  assert.equal(await page.evaluate(()=>document.querySelector('[data-webhook-url]').textContent),target);
  assert.equal(deliveries.length,start+1);
  assert.equal(host.claude.sessions.length,calls);
  assert.equal(await page.evaluate(o=>JSON.stringify([localStorage,sessionStorage,location.href]).includes(o),origin),false);
  await page.evaluate(()=>document.querySelector('[data-webhook-help]').scrollIntoView({block:'center'}));
  await fit();
  await snapshot('bots-check-'+width);
}
