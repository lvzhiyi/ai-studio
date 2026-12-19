/** Run after npm run build. No login, Google requests, personal profile or cloud credits. */
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { runFlowPage } = require('../dist/explainer/flow-browser');
const projectUrl = 'https://flow.google.com/project/10000000-0000-4000-8000-000000000001';
const assetUrl = projectUrl + '/edit/20000000-0000-4000-8000-000000000002';
const referenceName = 'studio-presenter.png';

// Only the accessible controls exercised by the driver. Keep this independent of the driver's selectors.
function studio(price, duplicate) {
  return `<!doctype html><meta charset="utf-8">
  <button onclick="query.hidden=false">搜索</button>
  <input id="query" hidden aria-label="搜索" onkeydown="if(event.key==='Enter')document.getElementById('searchMatches').hidden=false">
  <div id="searchMatches" hidden>文本匹配项<img alt="生成的视频缩略图" onclick="location.href='${assetUrl}'"></div>
  <flow-base-prompt-box>
    <button id="start" onclick="picker.hidden=false">开始</button><button>结束</button>
    <img id="frame" hidden alt="素材图片">
    <div role="textbox" aria-label="您希望创作什么？" id="draft" contenteditable="true"></div>
    <button aria-label="设置触发器" onclick="opts.hidden=false">视频 · 720p · 8 秒<br>crop_16_9<br>x1</button>
    <button onclick="if(draft.innerText && !frame.hidden){sessionStorage.setItem('render', draft.innerText);draft.textContent='';console.info('submitted')}">开始生成</button>
  </flow-base-prompt-box>
  <div id="picker" hidden><input aria-label="搜索资源">
    <div role="listbox"><div role="option" aria-selected="true">${referenceName}</div>
    ${duplicate ? '<div role="option">' + referenceName + '</div>' : ''}</div>
    <button onclick="picker.hidden=true;frame.hidden=false;start.hidden=true">添加到提示</button>
  </div>
  <div id="opts" hidden onkeydown="if(event.key==='Escape')opts.hidden=true">
    ${['视频','帧','16:9','x1'].map(r=>'<label><input type="radio">'+r+'</label>').join('')}
    <button aria-label="选择模型系列" id="model" onclick="lite.hidden=false">Omni 1.2 Flash</button>
    <button hidden role="menuitem" id="lite" onclick="model.innerText=this.innerText;this.hidden=true">Veo 3.1 - Lite</button>
    <a href="#cost">${price} 个点数</a>
  </div>`;
}
const result = `<!doctype html><meta charset="utf-8">
<flow-editor-history-step-video><flow-expandable-prompt id="historyPrompt"></flow-expandable-prompt></flow-editor-history-step-video>
<button onclick="original.hidden=false">下载媒体内容</button>
<button id="original" role="menuitem" hidden>720p 原始尺寸</button>
<script>
historyPrompt.innerText=sessionStorage.getItem('render') || 'unrelated image';
original.onclick = async () => {
  const a=document.createElement('a');
  a.download='original.mp4';
  a.href=URL.createObjectURL(await (await fetch('/fixture.mp4')).blob());
  a.click();
};
</script>`;

async function isolatedBrowser() {
  const browser = await chromium.launch({ channel:'chrome', headless:true, chromiumSandbox:true,
    args:['--host-resolver-rules=MAP * ~NOTFOUND'] });
  const context = await browser.newContext({ acceptDownloads:true, serviceWorkers:'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(2500);
  if (process.env.FLOW_TEST_DEBUG) {
    page.on('pageerror', error => console.error(error.message));
    page.on('framenavigated', frame => console.log('fixture navigation', frame.url().split('/').slice(-2,-1)));
  }
  let bytes, price, duplicate, charges=0, downloads=0;
  page.on('console', msg=>{if(msg.text()==='submitted') charges++});
  // Intercept all traffic. No route may call continue(), fallback() or fetch().
  await context.route('**/*', async route=>{
    const url=route.request().url();
    if (url===projectUrl || url===assetUrl) return route.fulfill({
      status:200,contentType:'text/html; charset=utf-8', body:url===projectUrl ? studio(price,duplicate) : result,
    });
    if(url==='https://flow.google.com/fixture.mp4'){
      downloads++;
      return route.fulfill({status:200,contentType:'video/mp4', body:bytes});
    }
    await route.abort();
  });
  return {
    generate(input,{video,cost=10,ambiguous=false}){
      assert.equal(input.projectUrl,projectUrl);
      assert.equal(input.referenceName,referenceName);
      bytes=video; price=cost; duplicate=ambiguous;
      return runFlowPage(page,input);
    },
    counters:()=>({charges,downloads}),close:()=>browser.close(),
  };
}

async function test(){
  const session=await isolatedBrowser();
  let before=0;
  const input={projectUrl,referenceName,key:'f'.repeat(20),prompt:'请只讲下面一句话。\n“看这里。”',durationSec:3.5,
    signal:AbortSignal.timeout(22000),recoverOnly:false,beforeSubmit:async()=>{before++}};
  const video=Buffer.from('1234ftypisom0000');
  try {
    await assert.rejects(session.generate(input,{video,cost:11}),/超过 10 点/);
    await assert.rejects(session.generate(input,{video,ambiguous:true}),/同名/);
    assert.equal(before,0);
    assert.deepStrictEqual(await session.generate(input,{video}),video);
    assert.deepStrictEqual(await session.generate({...input,recoverOnly:true},{video}),video);
    assert.equal(before,1);
    assert.deepEqual(session.counters(),{charges:1,downloads:2});
    await assert.rejects(session.generate({...input,recoverOnly:true},{video:Buffer.from('not-an-mp4-stream')}),/不是 MP4/);
    const ac = new AbortController();
    const timer=setTimeout(()=>ac.abort(),1300);
    await assert.rejects(session.generate({...input,recoverOnly:true,key:'d'.repeat(20),signal:ac.signal},{video}));
    clearTimeout(timer);
    assert.deepEqual(session.counters(),{charges:1,downloads:3});
    console.log('PASS: fee cap, unique first frame, model, single output, prompt binding, MP4, resume without recharge, wrong result rejected');
  }finally{await session.close()}
}
module.exports={isolatedBrowser};
if(require.main===module) test().catch(e=>{console.error(e);process.exitCode=1});
