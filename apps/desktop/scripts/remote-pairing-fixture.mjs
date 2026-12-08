import {chromium} from 'playwright';
import {createServer} from 'node:https';
import {request} from 'node:http';
import {execFileSync} from 'node:child_process';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
import {isIP} from 'node:net';

/** This only changes a disposable profile's explicit extension layer, never shipped resources. */
export async function prepareRemotePairing({home,data,repository,node,relayOrigin}){
 const publicRelay=relayOrigin!==undefined;
 const configuredOrigin=relayOrigin??'https://relay.worka.test';
 const relay=new URL(configuredOrigin);
 if(publicRelay){
  if(relay.protocol!=='https:'||relay.origin!==configuredOrigin||relay.username||relay.password||relay.port||isIP(relay.hostname)||!relay.hostname.includes('.'))throw Error('Public pairing requires the relay DNS HTTPS origin');
  const response=await fetch(new URL('/issue',relay),{method:'GET',redirect:'error',credentials:'omit',signal:AbortSignal.timeout(30000)});
  await response.body?.cancel();assert.equal(response.status,405,'Public relay TLS/API preflight failed');
 }
 const directory=resolve(home,'remote-fixture');await mkdir(directory);
 const sockets=new Set();let server;
 if(!publicRelay){
 const profile=resolve(data,'dsh/profiles/web');await mkdir(profile,{recursive:true});
 await writeFile(resolve(profile,'cordis.patch.yml'),JSON.stringify([{insert:[{id:'isolated-remote-boundary',name:resolve(repository,'tests/fixtures/electron-remote-boundary.mjs'),config:{directory,node,tunnel:resolve(repository,'tests/fixtures/electron-owner-tunnel.mjs')}}]}]));
 const key=resolve(directory,'key.pem'),cert=resolve(directory,'cert.pem');
 execFileSync('/usr/bin/openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=owner.relay.worka.test'],{stdio:'ignore'});
 server=createServer({key:await readFile(key),cert:await readFile(cert)},async(req,res)=>{
  try{
   assert.equal(req.headers.host,'owner.relay.worka.test');
   const dial=JSON.parse(await readFile(resolve(directory,'owner.json'),'utf8'));
   const upstream=request(new URL(req.url,dial.upstream),{method:req.method,headers:req.headers},incoming=>{res.writeHead(incoming.statusCode,incoming.headers);incoming.pipe(res)});
   upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end()});res.on('close',()=>upstream.destroy());req.pipe(upstream);
  }catch{res.writeHead(503);res.end()}
 });
 server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket))});
 server.on('upgrade',async(req,socket,head)=>{
  try{
   assert.equal(req.headers.host,'owner.relay.worka.test');
   const dial=JSON.parse(await readFile(resolve(directory,'owner.json'),'utf8'));
   const upstream=request(new URL(req.url,dial.upstream),{headers:req.headers});
   upstream.on('upgrade',(response,remote,remainder)=>{
    socket.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n`+Object.entries(response.headers).map(([key,value])=>`${key}: ${value}\r\n`).join('')+'\r\n');
    if(remainder.length)socket.write(remainder);if(head.length)remote.write(head);remote.pipe(socket);socket.pipe(remote);socket.on('close',()=>remote.destroy());remote.on('error',()=>socket.destroy());
   });upstream.on('response',()=>socket.destroy());upstream.on('error',()=>socket.destroy());upstream.end();
  }catch{socket.destroy()}
 });
 await new Promise(done=>server.listen(0,'127.0.0.1',done));
 }
 let browser;
 return {
  relayOrigin:configuredOrigin,
  async verify(app,page){
   await page.getByRole('button',{name:'连接并生成二维码',exact:true}).click();
   const qr=page.getByRole('img',{name:'扫描二维码申请访问这台 Worka'});await qr.waitFor({timeout:45000});
   assert.equal(await qr.evaluate(image=>image.complete&&image.naturalWidth>0),true);
   const qrPath=resolve(directory,'pairing-qr.png');await qr.screenshot({path:qrPath});
   const scannedUrl=execFileSync('/Library/Developer/CommandLineTools/usr/bin/swift',
    [resolve(repository,'tests/fixtures/decode-qr.swift'),qrPath],
    {encoding:'utf8',timeout:60000,env:{...process.env,DEVELOPER_DIR:'/Library/Developer/CommandLineTools'}}).trim();
   await page.getByRole('button',{name:'复制配对链接',exact:true}).click();
   await page.getByText('配对链接已复制。',{exact:true}).waitFor();
   const url=await app.evaluate(({clipboard})=>clipboard.readText());
   const invitation=new URL(url);assert.equal(invitation.protocol,'https:');assert.equal(invitation.pathname,'/pair');assert.ok(invitation.hash.length>1);
   if(publicRelay){
    assert.ok(invitation.hostname.endsWith('.'+relay.hostname));
    assert.equal(invitation.hostname.slice(0,-relay.hostname.length-1).includes('.'),false,'Owner must occupy its own direct relay subdomain');
   }else assert.equal(invitation.origin,'https://owner.relay.worka.test');
   assert.equal(scannedUrl,url,'rendered QR must decode to the current copied invitation');
   assert.equal(await page.evaluate(()=>navigator.clipboard.readText().then(()=>true,()=>false)),false,'clipboard reads remain denied');
   browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:[...(!publicRelay?[`--host-resolver-rules=MAP owner.relay.worka.test 127.0.0.1:${server.address().port}`]:[]),'--no-proxy-server']});
   const context=await browser.newContext({ignoreHTTPSErrors:!publicRelay,viewport:{width:390,height:844}}),phone=await context.newPage();
   phone.on('pageerror',error=>console.error('REMOTE_PAGE_ERROR',error.message));
   await phone.goto(scannedUrl);await phone.getByRole('textbox',{name:'设备名称'}).fill('桌面验收手机');
   await phone.getByRole('button',{name:'申请连接',exact:true}).click();
   await phone.getByText('请在主人电脑上批准这台设备。批准后会自动打开工作台。').waitFor();
   await page.getByRole('region',{name:'待批准设备'}).getByRole('button',{name:'批准',exact:true}).click();
   await phone.waitForURL('**/workbench/');await phone.locator('.desktop-trigger').waitFor();assert.equal(await phone.locator('.desktop-trigger span').textContent(),'我的桌面');
   assert.equal(await phone.evaluate(()=>typeof window.workaDesktop),'undefined');
   assert.equal((await context.cookies()).some(cookie=>cookie.name==='__Host-worka_owner'&&cookie.httpOnly&&cookie.secure),true);
   const connection=JSON.parse(await readFile(resolve(data,'dsh/workbench/connection.json'),'utf8'));
   const call=(method,input={})=>phone.evaluate(async({method,input,protocolVersion})=>{
    const response=await fetch('/workbench/api',{method:'POST',headers:{'content-type':'application/json','x-workbench-token':window.__WORKBENCH__.token},body:JSON.stringify({protocolVersion,method,input})});
    const result=await response.json();if(!result.ok)throw Error(method+': '+JSON.stringify(result.error));return result.data;
   },{method,input,protocolVersion:connection.protocolVersion});
   const desktops=await call('desktop.list');
   const {note}=await call('skill.instantiate',{skillId:'template:starter-note',requestId:'electron-owner-note',name:'手机新建便笺',desktopId:desktops[0].id,
     initialDocuments:[{collection:'items',id:'mobile',value:{title:'来自已批准手机',done:false}}]});
   await call('session.prepare',{desktopId:desktops[0].id,noteId:note.id});
   await phone.setViewportSize({width:390,height:480});
   const noteFrame=phone.frameLocator('iframe[title="手机新建便笺缩略视图"]');
   await noteFrame.getByRole('heading',{name:'手机新建便笺',exact:true}).waitFor();
   const anchors=await phone.locator('.note-card-anchor').evaluateAll(elements=>elements.map(element=>({rect:element.getBoundingClientRect().toJSON(),position:getComputedStyle(element).position})));
   assert.equal(anchors.length,2);assert.ok(anchors.every(anchor=>anchor.position==='relative'&&anchor.rect.left>=0&&anchor.rect.right<=390));
   assert.ok(anchors[1].rect.top>anchors[0].rect.bottom,'mobile notes must follow the shared vertical feed');
   for(const theme of ['light','dark']){
    await phone.evaluate(theme=>localStorage.setItem('worka:theme',theme),theme);await phone.reload();
    await phone.getByRole('button',{name:'桌面：我的桌面',exact:true}).waitFor();
    for(const width of [320,390,520,680]){
     await phone.setViewportSize({width,height:844});
     await phone.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
     const clipped=await phone.locator('.topbar button').evaluateAll(buttons=>buttons.filter(button=>{
      const rect=button.getBoundingClientRect();return rect.width>0&&(rect.left<0||rect.right>innerWidth||rect.top<0);
     }).map(button=>button.getAttribute('aria-label')||button.textContent));
     assert.deepEqual(clipped,[],`${theme} ${width}px toolbar entries must remain inside the viewport`);
     const targets=await phone.locator('.topbar button').evaluateAll(buttons=>buttons.map(button=>{const rect=button.getBoundingClientRect();return {width:rect.width,height:rect.height}}));
     assert.ok(targets.every(target=>target.width>=44&&target.height>=44),'mobile toolbar retains 44px touch targets');
     await phone.getByRole('button',{name:'远程连接',exact:true}).click();
     await phone.getByRole('dialog',{name:'远程连接',exact:true}).waitFor();
     await phone.getByRole('button',{name:'关闭远程连接',exact:true}).click();
     await phone.locator('.canvas-board').evaluate(board=>{board.scrollTop=0});
     const first=await phone.locator('.note-card-anchor').first().boundingBox(),header=await phone.locator('.topbar').boundingBox();
     assert.ok(first.y>=header.y+header.height,'mobile feed clears both toolbar islands');
    }
   }
   await phone.setViewportSize({width:390,height:480});
   await phone.evaluate(()=>localStorage.setItem('worka:theme','light'));await phone.reload();
   await noteFrame.getByRole('heading',{name:'手机新建便笺',exact:true}).waitFor();
   await phone.screenshot({path:resolve(home,'remote-cards-light-narrow.png')});
   await phone.evaluate(()=>localStorage.setItem('worka:theme','dark'));await phone.reload();
   await phone.getByRole('button',{name:'桌面：我的桌面',exact:true}).waitFor();
   await noteFrame.getByRole('heading',{name:'手机新建便笺',exact:true}).waitFor();
   const noteAnchor=phone.locator(`.note-card-anchor[data-note-id="${note.id}"]`);
   const beforeSearch=await noteAnchor.boundingBox();
   await phone.locator('.canvas-board').evaluate((board,atTop)=>{board.scrollTop=atTop?board.scrollHeight:0;},beforeSearch.y<phone.viewportSize().height/2);
   await phone.getByRole('button',{name:/搜索/}).first().click();
   await phone.getByRole('searchbox',{name:'搜索便笺或资料'}).fill('手机新建便笺');
   await phone.getByRole('button',{name:'定位 手机新建便笺',exact:true}).click();
   await phone.waitForFunction(noteId=>{const rect=document.querySelector(`.note-card-anchor[data-note-id="${noteId}"]`)?.getBoundingClientRect(),header=document.querySelector('.topbar')?.getBoundingClientRect();return rect&&header&&rect.top>=header.bottom&&rect.bottom<=window.innerHeight;},note.id);
   const located=await noteAnchor.boundingBox();
   const toolbar=await phone.locator('.topbar').boundingBox();
   assert.ok(located.x>=0&&located.x+located.width<=390&&located.y>=toolbar.y+toolbar.height&&located.y+located.height<=480,'search must locate the same note below the toolbar inside the mobile viewport');
   await phone.screenshot({path:resolve(home,'remote-cards-dark-located.png')});
   await noteFrame.getByRole('heading',{name:'手机新建便笺',exact:true}).click();
   await phone.getByRole('button',{name:'打开关联对话',exact:true}).click();
   const native=phone.frameLocator('iframe[title="原生 DSH 对话"]');
   const composer=native.locator('[data-composer-input][contenteditable=true]');await composer.waitFor();
   await composer.pressSequentially('远程未发送草稿');assert.equal(await composer.innerText(),'远程未发送草稿');
   await phone.setViewportSize({width:390,height:844});
   await phone.screenshot({path:resolve(home,'remote-owner-mobile.png')});
   await page.getByRole('button',{name:'撤销 桌面验收手机',exact:true}).click();
   await phone.waitForURL('**/pair',{timeout:15000});await phone.getByRole('heading',{name:'连接这台设备'}).waitFor();
   assert.equal(await phone.getByText('我的桌面',{exact:true}).count(),0);
   await page.getByRole('button',{name:'断开连接',exact:true}).click();
   await page.getByText('未连接',{exact:true}).waitFor();
   console.log('PACKAGED_OWNER_PAIR_APPROVE_ENTER_REVOKE_OK',{home,transport:publicRelay?'public relay, bundled production client, normal TLS trust; no model calls':'local TLS proxy and managed tunnel fixture; no public server or model calls'});
  },
  async diagnose(){if(browser)for(const context of browser.contexts())for(const page of context.pages()){console.error('REMOTE_PHONE_FAILURE',await page.locator('body').innerText());await page.screenshot({path:resolve(home,'remote-phone-failure.png')});}},
  async close(){await browser?.close();for(const socket of sockets)socket.destroy();if(server)await new Promise(done=>server.close(done))},
 };
}
