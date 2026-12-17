const vm = require('node:vm');
const fs = require('node:fs');
const assert = require('node:assert/strict');
function event() { return { addListener(fn) { this.fire = fn; } }; }
function storage(data) {
  return {
    get: async keys => Object.fromEntries([keys].flat().map(k=>[k,data[k]])),
    set: async obj => Object.assign(data,obj),
    remove: async k => delete data[k]
  };
}
const local = {}, session = {}, alarms = {}, notifications = [], tabs = new Map();
let seq = 1, fail = 'read', activeCreates = 0, badge;
let focused=1;
const chrome = {
  windows:{getLastFocused:async()=>({id:focused}),update:async id=>{focused=id}},
  storage:{local:storage(local),session:storage(session)},
  action:{setBadgeText:async ({text})=>{badge=text},setBadgeBackgroundColor:async()=>{}},
  alarms:{
    get: async k=>alarms[k], clear: async k=>delete alarms[k],
    create:async (k,o)=>{alarms[k]={scheduledTime:o.when,...o}}, onAlarm:event()
  },
  notifications:{create: async (id,msg)=>notifications.push({id,...msg}),clear:async()=>{},onClicked:event()},
  runtime:{onMessage:event(),onInstalled:event(),onStartup:event(),getURL:s=>s},
  tabs:{
    onRemoved:event(),onActivated:event(),
    query:async()=>[...tabs.values()],
    create:async ({active,url})=>{
      if (active) activeCreates++;
      const tab = {active,url,id:seq++,windowId:1,index:seq-2};
      tabs.set(tab.id, tab);
      return tab;
    },
    reload:async id=>chrome.tabs.update(id,{url:tabs.get(id).url}),
    get:async id=>tabs.get(id),remove:async id=>tabs.delete(id),
    update:async (id,{url,active})=>{
      const tab=tabs.get(id);
      if(active){tab.active=true;chrome.tabs.onActivated.fire({tabId:id});return tab;}
      tab.url=url;
      if(tab.active)return;
      if(fail==='takeover') {
        fail=null;
        tab.active=true;
        chrome.tabs.onActivated.fire({tabId:id});
        return;
      }
      if(fail==='close') {
        tabs.delete(id);
        chrome.tabs.onRemoved.fire(id);
        fail=null;
        return;
      }
      const type=url.endsWith('1349') && fail ? (fail==='read'?'CALENDAR_ERROR':'NOTICE_REQUIRED') : 'CALENDAR_DATA';
      const data={times:['08:00-09:00'],days:[{date:'2030-01-02',cells:['可预约']}]};
      chrome.runtime.onMessage.fire({type,url,data},{tab,url,frameId:0},()=>{});
    }
  }
};
const ctx=vm.createContext({chrome,URL,console,setTimeout,clearTimeout,importScripts(){}});
for(const name of ['config','booking-tabs','background'])vm.runInContext(fs.readFileSync(__dirname+'/../chrome_extension/'+name+'.js','utf8'),ctx);
const wait=async()=>{for(let i=0;i<30;i++)await new Promise(r=>setImmediate(r))};
const alerts=()=>notifications.filter(n=>n.id==='tennis-issue').length;
(async()=>{
  await ctx.ensureSchedule(true);await wait();
  assert.equal(badge,'!');
  assert.equal(alerts(),1);
  assert.equal(Object.keys(local.previousAvailability).length,4);
  assert.ok(alarms['tennis-poll'].scheduledTime<=Date.now()+60000);
  assert.equal(alarms['tennis-watch'].periodInMinutes,1);
  await ctx.runPoll();
  assert.equal(alerts(),1);
  assert.equal(local.failures,2);
  fail=null;
  await ctx.runPoll();
  assert.equal(local.lastError,'');
  assert.equal(badge,'5');
  assert.ok(notifications.some(n=>n.title.includes('已恢复')));
  fail='close';
  await ctx.runPoll();
  assert.match(local.lastError,/已关闭/);
  fail='notice';
  await ctx.runPoll();
  assert.equal(local.issue.kind,'notice');
  assert.equal(activeCreates,0);
  assert.equal(tabs.size,0);
  await ctx.openIssue();
  const sender={tab:tabs.get(session.review.tabId),url:session.review.url};
  const hash='a'.repeat(64);
  await ctx.rememberNotice({...sender,tab:{id:-1}},hash);
  assert.equal(local.approvedNotices,undefined);
  fail=null;
  await ctx.rememberNotice(sender,hash);
  assert.equal(Object.values(local.approvedNotices)[0],hash);
  assert.equal(sender.tab.active,true);
  assert.equal(activeCreates,1);
  const id=await ctx.monitorTab();
  const venue=Object.keys(local.approvedNotices)[0];
  const pending={venue};
  vm.runInContext('pendingReads',ctx).set(id,pending);
  assert.equal(await ctx.canConfirm(pending,id,hash),true);
  assert.equal(await ctx.canConfirm(pending,id,'b'.repeat(64)),false);
  tabs.get(id).active=true;
  assert.equal(await ctx.canConfirm(pending,id,hash),false);
  await ctx.closeMonitorTab();
  assert.ok(tabs.has(id));
  delete alarms['tennis-poll'];
  await ctx.ensureSchedule();await wait();
  assert.ok(alarms['tennis-poll']);
  session.running=true;
  await ctx.ensureSchedule();await wait();
  assert.ok(notifications.some(n=>n.message.includes('中断')));
  assert.equal(session.running,false);
  assert.equal(local.issue,null);
  const url='https://booking.fudan.edu.cn/reservation/fe/site/reservationInfo?id=1349';
  const page=await chrome.tabs.create({url:url+'&extra=1#top',active:true});
  page.windowId=8;page.index=3;
  const unrelated=await chrome.tabs.create({url:'https://example.org/',active:false});
  const n=seq;
  await ctx.selectMonitor(page.id,url);await wait();
  assert.equal(seq,n);
  assert.equal(session.waitingForTab,true);
  assert.equal(page.url,url+'&extra=1#top');
  assert.equal((await ctx.tabPanel()).tabs.find(t=>t.id===page.id).position,4);
  page.active=false;
  chrome.tabs.onActivated.fire({tabId:unrelated.id});
  await wait();
  assert.ok(page.url.endsWith('1135'));
  assert.equal(session.waitingForTab,undefined);
  assert.equal(seq,n);
  assert.equal(unrelated.url,'https://example.org/');
  fail='takeover';
  await ctx.runPoll();
  assert.ok(page.url.endsWith('1349'));
  assert.equal(session.waitingForTab,true);
  assert.equal(seq,n);
  page.active=false;
  chrome.tabs.onActivated.fire({tabId:unrelated.id});
  await wait();
  assert.ok(page.url.endsWith('1135'));
  assert.equal(seq,n);
  page.windowId=9;page.index=1;
  await ctx.locateTab(page.id);
  assert.equal(focused,9);
  assert.equal(page.active,true);
  await ctx.runPoll();
  assert.equal(badge,'Ⅱ');
  assert.equal(seq,n);
  const spare=await chrome.tabs.create({url:url+'&extra=1',active:false});
  spare.windowId=9;
  await ctx.openBooking(url);
  assert.equal(spare.active,true);
  assert.equal(seq,n+1);
  page.active=false;
  await assert.rejects(ctx.closeBookingTab(unrelated.id,unrelated.url));
  await assert.rejects(ctx.closeBookingTab(spare.id,url));
  assert.ok(tabs.has(spare.id));
  await ctx.closeBookingTab(spare.id,spare.url);
  assert.ok(!tabs.has(spare.id) && tabs.has(unrelated.id));
  await wait();
  page.url='https://example.org/other';
  await ctx.runPoll();
  assert.equal(local.issue.kind,'binding');
  assert.equal(page.url,'https://example.org/other');
  tabs.delete(page.id);
  await chrome.tabs.onRemoved.fire(page.id);await wait();
  assert.ok((await ctx.getBinding()).missing);
  assert.equal(seq,n+1);
  await assert.rejects(ctx.selectMonitor(unrelated.id));
  await ctx.selectMonitor(null);await wait();
  assert.equal(await ctx.getBinding(),null);
  assert.equal(local.issue,null);
  assert.equal(seq,n+2);
  console.log('PASS: existing tab, activation, cross-window locate, reuse, navigation, close, unbind');
  local.settings={autoEnabled:false};
  await ctx.ensureSchedule();
  assert.deepEqual(alarms,{});
  console.log('PASS: partial failure, retries, dedup, recovery, closed tab, review authorization, missing alarm, worker restart, disable');
})().catch(e=>{console.error(e);process.exitCode=1});
