// A/B loads each complete Veridis entry point. Luker CSS and jQuery are pinned;
// host lifecycle/data and the binding backend response are controlled fixtures.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require=createRequire(process.env.BLAI_TEST_MODULES || import.meta.url);
const {chromium}=require('playwright');
const base=process.env.BLAI_AB_BASE; if(!base)throw Error('Set BLAI_AB_BASE to a workspace containing the original source snapshot');
const roots={original:process.env.BLAI_AB_ORIGINAL || 'Veridis-Rewrite-original-46182c6',
 candidate:process.env.BLAI_AB_CANDIDATE || fileURLToPath(new URL('..',import.meta.url))};
const reference=process.env.BLAI_AB_REFERENCE;
if(!reference)throw Error('Set BLAI_AB_REFERENCE to a folder containing pinned jquery.js and luker-style.css');
const prefix='/scripts/extensions/third-party/Veridis-Rewrite/';
const scriptStub=`export const chat=[],event_types=Object.fromEntries(['APP_READY','CHAT_CHANGED','MESSAGE_RECEIVED','MESSAGE_EDITED','MESSAGE_UPDATED','CHARACTER_MESSAGE_RENDERED','USER_MESSAGE_RENDERED','MESSAGE_SWIPED','MESSAGE_DELETED','GENERATION_STARTED','GENERATION_ENDED','GENERATION_STOPPED','STREAM_TOKEN_RECEIVED'].map(x=>[x,x]));
const listeners=new Map();export const eventSource={on(e,f){if(!listeners.has(e))listeners.set(e,[]);listeners.get(e).push(f)},off(e,f){listeners.set(e,(listeners.get(e)||[]).filter(x=>x!==f))},makeFirst(){},makeLast(){},async emit(e,...a){for(const f of listeners.get(e)||[])await f(...a)}};
export const CLIENT_VERSION='Luker:fixture',streamingProcessor=null;
export function saveSettingsDebounced(){window.counts.settingsSaves++}
export async function saveChat(){window.counts.chatSaves++}
window.host={chat,eventSource,eventTypes:event_types,chatId:'fixture',characters:[{name:'Fixture'}],characterId:0,chatMetadata:{},getCurrentChatId:()=> 'fixture',getRequestHeaders:()=>({}),saveChat,updateMessageBlock(){}};`;
const extensionsStub=`const extensionName='ultimate_purifier_ai_rewrite';
export const extension_settings={[extensionName]:{logLevel:0,showComposerAiRewriteButton:false,guidedTourSeen:{main:true,deepClean:true},aiRewrite:{enabled:true,autoTriggerEnabled:false}}};
export const extensionTypes={'third-party/Veridis-Rewrite':'local'},extensionNames=['third-party/Veridis-Rewrite'];
export const getContext=()=>window.host;
export async function renderExtensionTemplateAsync(dir,id,data){return (await(await fetch('/scripts/extensions/'+dir+'/'+id+'.html')).text()).replace('{{logoUrl}}',data.logoUrl)}
export async function getExtensionManifest(){return await(await fetch('${prefix}manifest.json')).json()}
window.settings=extension_settings[extensionName];`;
const html=`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/luker-style.css">
<style>html,body{width:100%;height:100%;margin:0}#sheld{position:absolute;top:0;left:24.5%;width:51%;height:100vh}#chat{overflow:auto;height:80vh}@media(max-width:600px){#sheld{left:0;width:100%}}</style>
<body><div id="extensions_settings"></div><div id="data_bank_wand_container"></div><div id="sheld"><div id="chat"></div><textarea id="send_textarea"></textarea></div>
<script>window.counts={chatSaves:0,settingsSaves:0,rectReads:0,layoutCallbacks:0,resizeCallbacks:0,mutations:0};const nativeRect=Element.prototype.getBoundingClientRect;Element.prototype.getBoundingClientRect=function(){if(this.id==='sheld')counts.rectReads++;return nativeRect.call(this)};
const MO=MutationObserver;window.MutationObserver=class extends MO{constructor(fn){super((records,self)=>{counts.mutations++;if(records.some(r=>r.type==='attributes'&&['blai-purifier-popup','sheld'].includes(r.target.id)||r.target===document.body))counts.layoutCallbacks++;fn(records,self)})}};
const RO=ResizeObserver;window.ResizeObserver=class extends RO{constructor(fn){super((entries,self)=>{counts.resizeCallbacks++;fn(entries,self)})}};
window.LukerAndroid={};window.TavernHelper={generateRaw(){throw Error('unexpected model call')}};</script><script src="/jquery.js"></script>
<script type="module">const manifest=await(await fetch('${prefix}manifest.json')).json();
const sheet=document.createElement('link');sheet.rel='stylesheet';sheet.href='${prefix}'+manifest.css;document.head.append(sheet);
await import('${prefix}'+manifest.js);window.imported=true;</script>`;
const requests=[],results=[];
const server=http.createServer((req,res)=>{
 const url=new URL(req.url,'http://fixture'), version=url.searchParams.get('version')||req.headers.cookie?.match(/version=([^;]+)/)?.[1]||'original';
 const root=path.resolve(base,roots[version]||roots.original);let body,type='text/javascript';
 if(url.pathname==='/'){res.setHeader('Set-Cookie','version='+version);body=html;type='text/html;charset=utf-8'}
 else if(url.pathname==='/lib.js')body='export const yaml={parse:JSON.parse};';
 else if(url.pathname==='/script.js')body=scriptStub;
 else if(url.pathname==='/scripts/extensions.js')body=extensionsStub;
 else if(url.pathname==='/scripts/personas.js')body="export const user_avatar='fixture.png';";
 else if(url.pathname==='/scripts/world-info.js')body='export const world_info={},worldInfoCache=new Map();';
 else if(url.pathname==='/scripts/util/stream-fadein.js')body='export function applyStreamFadeIn(){}';
 else if(['/jquery.js','/luker-style.css'].includes(url.pathname)){body=fs.readFileSync(path.join(reference,url.pathname.slice(1)));type=url.pathname.endsWith('.css')?'text/css':type}
 else if(url.pathname.startsWith('/api/')){requests.push({version,path:url.pathname,method:req.method});type='application/json';body=JSON.stringify({currentCommitHash:'46182c691688360ee698f3d9d44b46fbfb057d64',revision:1,data:{}})}
 else if(url.pathname.startsWith(prefix)){
  const file=path.resolve(root,url.pathname.slice(prefix.length));if(!file.startsWith(root+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){res.writeHead(404);return res.end()}
  body=fs.readFileSync(file);type=file.endsWith('.css')?'text/css':file.endsWith('.html')?'text/html':file.endsWith('.json')?'application/json':file.endsWith('.png')?'image/png':type;
  res.setHeader('Cache-Control',file.endsWith('manifest.json')?'no-cache':'public, max-age=14400');
 }else {res.writeHead(404);return res.end()}
 res.setHeader('Content-Type',type);res.end(body);
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await chromium.launch({headless:true,executablePath:process.env.BLAI_TEST_CHROME || undefined});
try{
 const warm=await browser.newPage({viewport:{width:390,height:844}});
 warm.setDefaultTimeout(7000);
 const warmErrors=[];
 warm.on('pageerror',error=>warmErrors.push(error.message));
 const visit=async version=>{
  await warm.goto('http://127.0.0.1:'+server.address().port+'/?version='+version,{waitUntil:'networkidle'});
  await warm.waitForFunction(()=>window.imported&&document.querySelector('#blai-tools-version-content')?.textContent.trim(),null,{timeout:10000});
 };
 await visit('original');
 await visit('candidate');
 await warm.evaluate(()=>document.getElementById('blai-wand-btn-panel').click());
 await warm.locator('#blai-open-new-rule-btn').click();
 await warm.locator('#blai-edit-name').fill('范围测试');
 await warm.locator('.blai-edit-subrule-btn').first().click();
 const scope=warm.locator('#blai-modal-sub-scope'),excludes=warm.locator('#blai-modal-sub-excludes');
 assert.equal(await scope.inputValue(),'all');
 assert.equal(await excludes.inputValue(),'');
 await warm.locator('#blai-modal-sub-mode').selectOption('text');
 await warm.locator('#blai-modal-sub-rewrite-mode').selectOption('ai');
 await scope.selectOption('narration');
 assert.match(await warm.locator('#blai-modal-sub-scope-hint').innerText(),/只改旁白/);
 await warm.waitForFunction(()=>getComputedStyle(document.querySelector('#blai-subrule-edit-modal')).opacity==='1');
 await warm.locator('#blai-modal-sub-target').fill('死命');
 await excludes.fill(' 死命令 \n\n死命令\n短语 A，B');
 for(const [width,height] of [[360,744],[390,844],[1366,900]]){
  await warm.setViewportSize({width,height});
  await scope.scrollIntoViewIfNeeded();
  const fits=await warm.locator('.blai-subrule-modal-body').evaluate(el=>el.scrollWidth<=el.clientWidth+1);
  assert.ok(fits,'subrule fields fit at '+width);
  assert.ok(await warm.locator('#blai-modal-sub-save').isVisible());
  await warm.screenshot({path:path.join(base,'scope-'+width+'.png')});
  await excludes.evaluate(el=>el.scrollIntoView({block:'center'}));
  await warm.screenshot({path:path.join(base,'excludes-'+width+'.png')});
 }
 await warm.locator('#blai-modal-sub-save').click();
 await warm.locator('#blai-edit-save').click();
 await warm.setViewportSize({width:360,height:744});
 await warm.locator('.blai-home-rule-source').first().waitFor();
 await warm.screenshot({path:path.join(base,'scope-card.png')});
 await warm.locator('#blai-preset-search').click();
 await warm.locator('#blai-rule-search-input').fill('死命');
 await warm.locator('#blai-rule-search-submit').click();
 await warm.locator('.blai-rule-search-menu-toggle').first().click();
 await warm.locator('.blai-rule-search-menu-item[data-action="subrule"]').click();
 assert.equal(await scope.inputValue(),'narration');
 assert.equal(await excludes.inputValue(),'死命令\n短语 A，B');
 await scope.selectOption('dialogue');
 await warm.locator('#blai-modal-sub-save').click();
 await warm.locator('#blai-rule-search-back').click();
 const download=warm.waitForEvent('download');
 await warm.evaluate(()=>document.querySelector('#blai-preset-export').click());
 const payload=JSON.parse(fs.readFileSync(await (await download).path(),'utf8'));
 const entry=payload.rules.find(rule=>rule.name==='范围测试').subRules[0];
 assert.equal(entry.textScope,'dialogue');
 assert.deepEqual(entry.excludes,['死命令','短语 A，B']);
 await visit('candidate');
 await warm.evaluate(()=>document.getElementById('blai-wand-btn-panel').click());
 const chooser=warm.waitForEvent('filechooser');
 await warm.evaluate(()=>document.querySelector('#blai-preset-import').click());
 await (await chooser).setFiles({name:'scope.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(payload))});
 await warm.locator('#blai-import-switch').click();
 await warm.waitForFunction(()=>settings.activePreset==='scope');
 warm.once('dialog',dialog=>dialog.accept('copy'));
 await warm.evaluate(()=>document.querySelector('#blai-preset-new').click());
 await warm.locator('#blai-preset-select').selectOption('scope');
 await warm.locator('#blai-batch-toggle').click();
 await warm.locator('#blai-btn-select-all').click();
 await warm.locator('#blai-btn-batch-transfer').click();
 await warm.locator('#blai-transfer-target').selectOption('copy');
 await warm.locator('#blai-transfer-copy').click();
 await warm.locator('#blai-preset-select').selectOption('copy');
 assert.deepEqual(await warm.evaluate(()=>settings.rules.find(rule=>rule.name==='范围测试').subRules[0]),entry);
 assert.deepEqual(warmErrors,[]);
 console.log('PASS 3.3 scope editor at 360/390/1366, search edit, export, reload, import, copy and preset switching');
 await warm.setViewportSize({width:390,height:844});
 await visit('candidate');
 await warm.evaluate(()=>document.getElementById('blai-wand-btn-panel').click());
 await warm.locator('#blai-semantic-tab').click();
 await warm.locator('#blai-semantic-examples').click();
 assert.equal(await warm.locator('.blai-semantic-row').count(),6);
 assert.equal(await warm.locator('#blai-regular-tools').isVisible(),false);
 assert.equal(await warm.locator('#blai-semantic-list').evaluate(el=>getComputedStyle(el).display),'grid');
 await warm.locator('#blai-close-btn').click();
 await warm.evaluate(async()=>{
  window.calls=0;
  Object.assign(settings.aiRewrite,{apiKey:'fixture',baseUrl:'https://fixture.invalid',model:'stub',semanticMode:'full',xmlScopeTag:'content'});
  settings.rules=[{name:'动作',subRules:[{remark:'速度修饰',mode:'text',rewriteMode:'ai',targets:['慢条斯理'],aiPromptTemplate:'去掉修饰'}]}];
  const original='<content>他慢条斯理地转动钥匙。她把事实收进小抽屉。多余旁白。「别动！」灯亮了。</content>';
  host.chat.push({mes:original,is_user:false,swipe_id:1,swipes:['另一条回复',original],extra:{}});
  document.getElementById('chat').innerHTML='<div class="mes" mesid="0"><div class="mes_text"></div><div class="mes_buttons"></div></div>';
  window.TavernHelper.generateRaw=async()=>{
   window.calls++;
   const deletion={ruleId:'example-memory',text:''};
   return JSON.stringify({'hit-1':'他转动钥匙。',s2:{ruleId:'example-memory',text:'她记住了。'},s3:deletion,s4:deletion});
  };
  await host.eventSource.emit('CHAT_CHANGED','fixture');
  document.querySelector('#chat .blai-diff-btn-top').click();
 });
 await warm.locator('#blai-diff-ai-rewrite').click();
 const content=warm.locator('#blai-diff-modal-content');
 const summary=content.locator('.blai-diff-summary');
 assert.match(await summary.innerText(),/全文巡检完成[\s\S]*常规改写 1 句 · 语义补改 2 句/);
 assert.equal(await content.locator('details').count(),0);
 assert.equal(await content.locator('.blai-diff-snippet').count(),3);
 const headings=content.locator('.blai-diff-origins:visible');
 const toggleRules=async()=>{
  await warm.locator('#blai-diff-menu-toggle').click();
  await warm.locator('#blai-diff-related-mode-toggle').click();
 };
 const reopenDiff=async enabled=>{
  await warm.locator('#blai-diff-modal-close').click();
  await warm.locator('#chat .blai-diff-btn-top').click();
  await summary.waitFor();
  assert.equal(await warm.locator('#blai-diff-related-mode-toggle').getAttribute('aria-pressed'),String(enabled));
  assert.equal(await headings.count(),enabled?3:0);
 };
 assert.equal(await headings.count(),0);
 const beforeToggle=await warm.evaluate(()=>({...counts}));
 await toggleRules();
 assert.deepEqual(await headings.allTextContents(),['常规命中速度修饰','语义补改记忆收纳','语义补改记忆收纳']);
 await reopenDiff(true);
 await toggleRules();
 await reopenDiff(false);
 assert.deepEqual(await warm.evaluate(()=>[counts.settingsSaves,counts.chatSaves]),[beforeToggle.settingsSaves+2,beforeToggle.chatSaves]);
 assert.equal(await headings.count(),0);
 assert.equal(await content.locator('del[data-blai-source="2"]').innerText(),'多余旁白。');
 await content.locator('[data-blai-source="0"]').first().click();
 assert.match(await warm.locator('#blai-diff-related-body').innerText(),/常规命中 · 速度修饰/);
 assert.ok(await warm.locator('#blai-fragment-restore').isVisible());
 await warm.locator('#blai-diff-related-close').click();
 await warm.locator('#blai-diff-mode-toggle').click();
 await content.locator('.blai-diff-full-text').waitFor();
 await toggleRules();
 await reopenDiff(true);
 assert.equal(await headings.count(),3);
 await content.locator('[data-blai-source="1"]').first().press('Enter');
 assert.match(await warm.locator('#blai-diff-related-body').innerText(),/语义补改 · 记忆收纳/);
 await warm.locator('#blai-diff-related-close').click();
 await warm.locator('#blai-diff-revert-toggle').click();
 await content.getByText(/已撤回净化/).waitFor();
 assert.match(await warm.evaluate(()=>host.chat[0].mes),/多余旁白。「别动！」/);
 await warm.locator('#blai-diff-revert-toggle').click();
 await summary.waitFor();
 assert.deepEqual(await warm.evaluate(()=>[calls,...host.chat[0].swipes]),[1,'另一条回复','<content>他转动钥匙。她记住了。「别动！」灯亮了。</content>']);
 assert.deepEqual(warmErrors,[]);
 await warm.close();
 console.log('PASS four-hour cache upgrade, one generation, recorded deletion, dialogue protection, fragment controls, undo, restore and Swipe isolation');
 for(const version of Object.keys(roots)){
  const context=await browser.newContext({viewport:{width:360,height:744},isMobile:true,hasTouch:true});
  await context.route('https://**/*',route=>route.fulfill({contentType:'application/json',body:JSON.stringify({version:'3.5',update_note:'fixture',object:{sha:'46182c691688360ee698f3d9d44b46fbfb057d64'}})}));
  const page=await context.newPage(),errors=[];page.on('pageerror',e=>{errors.push(e.message);console.log('ERROR '+e.message)});page.on('console',msg=>{if(msg.type()==='error')console.log('CONSOLE '+msg.text())});
  const cdp=await context.newCDPSession(page);await cdp.send('Emulation.setCPUThrottlingRate',{rate:6});
  await page.goto('http://127.0.0.1:'+server.address().port+'/?version='+version,{waitUntil:'networkidle'});
  await page.waitForFunction(()=>window.imported&&document.getElementById('blai-tools-version-content')?.textContent.trim(),null,{timeout:10000}).catch(async e=>{console.log(await page.evaluate(()=>({imported:window.imported,body:document.body.innerText.slice(-1300)})));throw e});
  await page.waitForTimeout(900);
  const initial=await page.evaluate(()=>({...counts}));
  const timing=await page.evaluate(async()=>{
   const start=performance.now();host.chat.splice(0,host.chat.length,...Array.from({length:700},(_,i)=>({is_user:false,mes:'<content>两人搬来两个箱子。第'+i+'页。</content>',extra:{fixture:true}})));
   const p=fetch('/api/plugins/st-bainiaodata/fixture-binding').then(r=>r.json());
   await host.eventSource.emit('CHAT_CHANGED','fixture');
   const fragment=document.createDocumentFragment();for(let i=0;i<700;i++){const e=document.createElement('div');e.className='mes';e.setAttribute('mesid',i);e.innerHTML='<div class="mes_buttons"><span class="mes_edit"></span></div><div class="mes_text">两个人搬来两个箱子。</div><div class="swipeRightBlock"></div>';fragment.append(e)}
   document.getElementById('chat').append(fragment);await host.eventSource.emit('GENERATION_STARTED','normal',{},true);await p;
   return performance.now()-start;
  });
  await page.waitForTimeout(1000);const opened=await page.evaluate(()=>({...counts}));
  const churn=await page.evaluate(async()=>{const before={...counts};for(let i=0;i<30;i++){document.body.classList.toggle('fixture-switch');document.getElementById('sheld').style.height=(740+i%2)+'px';await new Promise(requestAnimationFrame)}return{before,after:{...counts}}});
  await page.waitForTimeout(500);const settled1=await page.evaluate(()=>({...counts}));await page.waitForTimeout(500);const settled2=await page.evaluate(()=>({...counts}));
  assert.deepEqual(errors,[]);assert.equal(settled2.chatSaves,0);assert.equal(settled1.rectReads,settled2.rectReads,'no persistent layout loop');
  const checks=[];
  if(version==='candidate'){
   assert.equal(initial.rectReads,0);assert.equal(settled2.rectReads,0);assert.equal(settled2.layoutCallbacks,0);assert.equal(settled2.resizeCallbacks,0);
   checks.push('closed mobile window performs zero host layout reads or layout callbacks');
   await page.evaluate(()=>document.getElementById('blai-purifier-popup').style.display='grid');
   await page.waitForFunction(()=>matchMedia('(max-width: 600px)').matches);
   const mobile=await page.evaluate(async()=>{const before={...counts};for(let i=0;i<8;i++){document.body.classList.toggle('fixture-switch');document.getElementById('sheld').style.height=(740+i%2)+'px';await new Promise(requestAnimationFrame)}return{before,after:{...counts}}});
   assert.equal(mobile.after.rectReads,0);assert.equal(mobile.after.resizeCallbacks,0);checks.push('open mobile window also avoids host column measurements and observers');
   await page.setViewportSize({width:1920,height:1080});
   await page.waitForFunction(()=>Math.round(document.getElementById('blai-purifier-popup').getBoundingClientRect().width)===1040);
   await page.evaluate(()=>{document.getElementById('sheld').style.width='800px';document.getElementById('sheld').style.left='200px'});
   await page.waitForTimeout(100);assert.equal(await page.locator('#blai-purifier-popup').evaluate(el=>Math.round(el.getBoundingClientRect().width)),1040);assert.equal(await page.locator('#blai-purifier-popup').evaluate(el=>Math.round(el.getBoundingClientRect().left)),440);
   checks.push('open desktop window is fixed at 1040px and centered independently of chat column');
   await page.evaluate(()=>document.getElementById('blai-purifier-popup').style.display='none');await page.waitForTimeout(150);
   const closed=await page.evaluate(async()=>{const before={...counts};for(let i=0;i<8;i++){document.body.classList.toggle('fixture-switch');document.getElementById('sheld').style.width=(800+i%2)+'px';await new Promise(requestAnimationFrame)}return{before,after:{...counts}}});
   assert.equal(closed.after.rectReads,closed.before.rectReads);assert.equal(closed.after.resizeCallbacks,closed.before.resizeCallbacks);assert.equal(closed.after.layoutCallbacks,closed.before.layoutCallbacks);assert.equal(closed.after.rectReads,0);assert.equal(closed.after.resizeCallbacks,0);checks.push('desktop window never registers layout observers or reads chat bounds');
   await page.evaluate(()=>document.getElementById('blai-purifier-popup').style.display='grid');
   await page.waitForFunction(()=>Math.round(document.getElementById('blai-purifier-popup').getBoundingClientRect().width)===1040);
   await page.evaluate(()=>{document.getElementById('sheld').style.width='100%';document.getElementById('sheld').style.left='0'});
   await page.setViewportSize({width:360,height:744});await page.waitForFunction(()=>matchMedia('(max-width: 600px)').matches);await page.waitForTimeout(150);
   const before=await page.evaluate(()=>({...counts}));await page.evaluate(()=>document.getElementById('sheld').style.width='320px');await page.waitForTimeout(200);
   assert.deepEqual(await page.evaluate(()=>({...counts})),before);checks.push('reopen and desktop-to-mobile breakpoint work entirely through CSS');
  }
  results.push({version,completeEntryPoint:true,cpuThrottle:6,viewport:360,initial,opened,churn,settled:settled2,chatOpenElapsedMs:timing,checks,errors});
  console.log(JSON.stringify(results.at(-1)));await context.close();
 }
}finally{fs.writeFileSync(path.join(base,'luker-original-ab-results.json'),JSON.stringify({results,requests,scope:'Complete Veridis entry point; pinned Luker CSS/jQuery; stub host lifecycle/backend, not an Android APK or actual memory service'},null,2));await browser.close();server.close()}
