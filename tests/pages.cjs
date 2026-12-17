const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
(async () => {
  const browser = await chromium.launch({channel:'chrome',headless:true});
  try {
    const page = await browser.newPage();
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' }));
    const calendar = '<dl><dt>时段</dt><dd>08:00-09:00</dd></dl><dl><dt>2030-01-01</dt><dd>可预约</dd></dl>';
    const dialog = '<div class="z_modal"><h2>阅读须知</h2><div class="z_modal_cont"><div class="introduce_ref1 editor_common_style">规则第一版</div></div><div class="btns"><button>返回</button><button id="ok">确定</button></div></div>';
    const script = name => path.join(__dirname, '../chrome_extension', name);
    async function load(html, hidden, known) {
      await page.goto('https://booking.fudan.edu.cn/reservation/fe/site/reservationInfo?id=1349');
      await page.setContent(html + '<button id="book">确定</button>');
      await page.evaluate(({hidden, known}) => {
        Object.defineProperty(document, 'hidden', {value:hidden});
        window.events = [];
        window.clicked = [];
        chrome.runtime = {sendMessage: async msg => {
          events.push(msg);
          return msg.type === 'CAN_CONFIRM' && msg.digest === known;
        }};
        document.addEventListener('click', e => {
          clicked.push(e.target.id);
          if (e.target.id === 'ok') document.querySelector('.z_modal').remove();
        });
      }, {hidden,known});
      await page.addScriptTag({path:script('content.js')});
    }
    async function wait(type) {
      await page.waitForFunction(t => events.some(e=>e.type===t),type,{timeout:5500});
      return page.evaluate(t => events.find(e=>e.type===t),type);
    }
    await load(dialog+calendar,false);
    await page.click('#ok');
    const {digest} = await wait('NOTICE_REVIEWED');
    assert.match(digest,/^[0-9a-f]{64}$/);
    await load(dialog.replace('id="ok">确定','id="ok" disabled>2s后确定')+calendar,true,digest);
    await page.waitForTimeout(1600);
    assert.deepEqual(await page.evaluate(()=>clicked),[]);
    await page.evaluate(()=>{ok.disabled=false;ok.textContent='确定'});
    assert.equal((await wait('CALENDAR_DATA')).data.days[0].cells[0],'可预约');
    assert.deepEqual(await page.evaluate(()=>clicked),['ok']);
    for (const [html,hidden] of [[dialog.replace('一版','二版'),true],[dialog,false],[dialog.replace('第一版','<img>第一版'),true]]) {
      await load(html+calendar,hidden,digest);
      assert.ok((await wait('NOTICE_REQUIRED')).data);
      assert.deepEqual(await page.evaluate(()=>clicked),[]);
    }
    await load(dialog,true);
    assert.equal((await wait('NOTICE_REQUIRED')).data,null);
    assert.deepEqual(await page.evaluate(()=>clicked),[]);
    console.log('PASS: trusted review, countdown, same text, changed text, foreground, media, blocked calendar');
    const fs = require('node:fs');
    await page.goto('https://example.org/');
    await page.setContent(fs.readFileSync(script('popup.html'),'utf8').replace(/<script.*script>|<link.*>/g,''));
    await page.addStyleTag({path:script('popup.css')});
    await page.addScriptTag({path:script('config.js')});
    await page.addScriptTag({path:script('popup.js')});
    await page.evaluate(()=>renderAvailability({settings:{autoEnabled:true},issue:{kind:'notice'},lastError:'南区网球场：请核对阅读须知',nextCheck:Date.now()+60000}));
    assert.ok(await page.isVisible('#openIssue'));
    assert.ok(await page.isVisible('#nextCheck'));
    await page.evaluate(()=>{
      renderTabPanel({ tabs:[{id:1,name:'南区网球场',windowId:1,current:true,active:true,position:2},
          {id:2,name:'江湾综合体育馆',windowId:7,position:4}], binding:{id:2}, checking:true });
      document.querySelector('#bookingDetails').open=true;
    });
    assert.equal(await page.locator('.tab-item').count(),2);
    assert.match(await page.innerText('#tabLocation'),/江湾综合体育馆.*第 4 个标签/);
    assert.equal(await page.locator('.tab-item .primary').last().isDisabled(),true);
    assert.ok(await page.isVisible('#locateMonitor'));
    assert.ok(await page.evaluate(()=>document.querySelector('main').scrollWidth<=document.querySelector('main').clientWidth));
    assert.equal(await page.locator('main > details').last().getAttribute('id'),'bookingDetails');
    assert.equal(await page.locator('.close-tab').count(),2);
    await page.evaluate(()=>{window.requests=[];tabAction=m=>requests.push(m)});
    const close=page.locator('.close-tab').first();
    await close.click();
    assert.equal(await close.innerText(),'确认关闭');
    assert.equal(await page.evaluate(()=>requests.length),0);
    await close.click();
    assert.deepEqual(await page.evaluate(()=>JSON.parse(JSON.stringify(requests[0]))),{type:'CLOSE_TAB',id:1});
    console.log('PASS: popup and tab list, close confirmation');
  } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1});
