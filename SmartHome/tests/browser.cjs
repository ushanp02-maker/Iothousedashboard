const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.GUARDIAN_CHROMIUM || undefined, headless: true
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const open = async section => {
      await page.locator('nav a[href="#' + section + '"]').click();
      await page.locator('#' + section).waitFor({ state: 'visible' });
    };
    const contains = async (selector, text) => assert.ok((await page.locator(selector).textContent()).includes(text), selector + ' should contain ' + text);
    const output = async expected => contains('#quick-controls', 'Active buzzer' + expected + 'Warning LED' + expected);
    await page.goto(process.env.GUARDIAN_URL || 'http://127.0.0.1:8000/');
    await contains('#metrics', '24.6 °C');
    await contains('#metrics', '58%');
    await open('settings');
    await page.locator('#temperature').fill('31.5');
    await page.locator('#humidity').fill('66');
    await page.locator('#simulate-motion').click();
    await open('overview');
    await contains('#metrics', '31.5 °C');
    await contains('#metrics', '66%');
    assert.ok(await page.locator('#chart polyline').count() >= 2);
    await contains('#metrics', 'Detected');
    assert.ok(await page.locator('#warning').isHidden());
    await output('Idle');
    await open('history');
    await contains('#event-list', 'Motion detected while disarmed');
    await open('settings');
    await page.locator('#clear-motion').click();
    await open('security');
    await page.getByRole('button', { name: 'Arm system', exact: true }).click();
    await open('settings');
    await page.locator('#simulate-motion').click();
    await page.locator('#warning').waitFor({ state: 'visible' });
    await open('overview');
    await output('Active');
    await contains('#telegram', 'preview only');
    await contains('#telegram', '31.5 °C');
    await page.getByRole('button', { name: 'Reset alarm', exact: true }).click();
    await output('Idle');
    assert.ok(await page.locator('#warning').isHidden());
    await open('settings');
    await page.locator('#cooldown').fill('120');
    await page.locator('#cooldown').press('Tab');
    await page.locator('#clear-motion').click();
    await page.locator('#simulate-motion').click();
    await page.locator('#warning').waitFor({ state: 'visible' });
    await open('overview');
    await contains('#telegram', 'cooldown active');
    await page.getByRole('button', { name: 'Disarm system', exact: true }).click();
    await output('Idle');
    await open('history');
    await contains('#event-list', 'Alarm reset manually');
    await contains('#event-list', 'suppressed by cooldown');
    await open('settings');
    await page.locator('#sensor-offline').check();
    await open('overview');
    await contains('#metrics', 'TemperatureUnavailable');
    await contains('#metrics', 'MotionUnavailable');
    await open('settings');
    await page.locator('#esp-offline').check();
    await contains('#connection', 'offline');
    await page.locator('#esp-offline').uncheck();
    await page.locator('#sensor-offline').uncheck();
    await page.locator('#mode').selectOption('hardware');
    await page.locator('#host').fill('127.0.0.1:38761');
    let apiArmed = false, sawCommand = false, online = true;
    await page.route('http://127.0.0.1:38761/api/**', async route => {
      if (!online) return route.abort();
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === '/api/arm') {
        assert.equal(request.method(), 'POST');
        assert.equal(request.headers()['x-guardian-command'], '1');
        apiArmed = url.searchParams.get('armed') === 'true';
        sawCommand = true;
      }
      const json = url.pathname === '/api/history'
        ? {events: [{message: 'ESP32 ready', timestamp: null, uptimeSeconds: 2}]}
        : {connected:true, armed:apiArmed, alarm:false, temperature:21.5, humidity:46, motion:false,
           dhtAvailable:true, pirAvailable:true, buzzer:false, led:false, notification:{status:'Ready', message:''}};
      await route.fulfill({json, headers:{'access-control-allow-origin':'*'}});
    });
    await page.getByRole('button', {name:'Connect', exact:true}).click();
    await page.locator('#connection.good').waitFor();
    await open('overview');
    await contains('#metrics', '21.5 °C');
    await contains('#recent', 'ESP32 ready');
    await page.getByRole('button', {name:'Arm system', exact:true}).click();
    await page.getByRole('button', {name:'Disarm system', exact:true}).waitFor();
    assert.ok(sawCommand);
    online = false;
    await page.locator('#connection.bad').waitFor();
    await contains('#metrics', 'TemperatureUnavailable');
    online = true;
    await page.locator('#connection.good').waitFor();
    await open('settings');
    await page.locator('#mode').selectOption('simulation');
    await open('overview');
    await contains('#metrics', '31.5 °C');
    await page.locator('#theme').click();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
    await page.setViewportSize({width:375,height:812});
    for (const section of ['overview','environment','security','history','settings']) {
      await open(section);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), section + ' overflows');
    }
    await open('overview');
    assert.deepEqual(errors, []);
    console.log('PASS: readings, trends, armed/disarmed motion, buzzer/LED, reset, event history, cooldown, sensor and ESP32 disconnection, mocked hardware commands and recovery, source switching, themes and all five mobile views');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
