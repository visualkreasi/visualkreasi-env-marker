// End-to-end test in a headless Chromium-based browser (Brave or Chromium) over CDP, no dependencies.
// Run: node test/e2e.mjs "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
// The browser permission prompt cannot be clicked by a test, so the test uses a copy of the
// extension whose manifest grants host access to prod.test, stag.test and other.test up front.
// All other code is identical to src/.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, cpSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const BROWSER = process.argv[2];
if (!BROWSER) {
  console.error('usage: node test/e2e.mjs <browser-path>');
  process.exit(2);
}
const CDP_PORT = 9461;
const work = mkdtempSync(join(tmpdir(), 'vk-env-marker-e2e-'));
const extension = join(work, 'extension');
const profile = join(work, 'profile');
cpSync(resolve('src'), extension, { recursive: true });
const manifest = JSON.parse(readFileSync(join(extension, 'manifest.json'), 'utf8'));
manifest.host_permissions = ['*://prod.test/*', '*://stag.test/*', '*://other.test/*'];
writeFileSync(join(extension, 'manifest.json'), JSON.stringify(manifest));

const web = createServer(function (request, response) {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end('<!doctype html><title>test</title><p>page content</p>');
});
await new Promise(function (done) { web.listen(0, '127.0.0.1', done); });
const WEB_PORT = web.address().port;

let browser = null;
let failed = 0;
const sleep = function (ms) { return new Promise(function (done) { setTimeout(done, ms); }); };

async function startBrowser(profileDir, extensionDir) {
  const loaded = extensionDir === undefined ? extension : extensionDir;
  browser = spawn(BROWSER, [
    '--headless=new', '--user-data-dir=' + profileDir, '--remote-debugging-port=' + CDP_PORT,
    '--disable-extensions-except=' + loaded, '--load-extension=' + loaded, '--no-first-run',
    '--no-default-browser-check', '--lang=en-US', '--host-resolver-rules=MAP *.test 127.0.0.1', 'about:blank',
  ], { stdio: 'ignore', env: Object.assign({}, process.env, { LANGUAGE: 'en_US', LANG: 'en_US.UTF-8' }) });
  for (let i = 0; i < 60; i++) {
    try {
      const version = await (await fetch('http://127.0.0.1:' + CDP_PORT + '/json/version')).json();
      return version.webSocketDebuggerUrl;
    } catch (error) {
      await sleep(250);
    }
  }
  throw new Error('browser did not start');
}

async function stopBrowser() {
  if (browser === null) {
    return;
  }
  const running = browser;
  browser = null;
  running.kill('SIGTERM');
  await new Promise(function (done) { running.once('exit', done); setTimeout(done, 5000); });
}

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise(function (done, fail) { socket.onopen = done; socket.onerror = fail; });
  let id = 0;
  const waiting = new Map();
  socket.onmessage = function (event) {
    const data = JSON.parse(event.data);
    if (data.id && waiting.has(data.id)) {
      waiting.get(data.id)(data);
      waiting.delete(data.id);
    }
  };
  const send = function (method, params, sessionId) {
    return new Promise(function (done) {
      id += 1;
      waiting.set(id, done);
      socket.send(JSON.stringify({ id: id, method: method, params: params || {}, sessionId: sessionId }));
    });
  };
  return { socket: socket, send: send };
}

async function evaluate(cdp, session, expression) {
  const reply = await cdp.send('Runtime.evaluate', { expression: expression, awaitPromise: true, returnByValue: true }, session);
  if (reply.error) {
    throw new Error(reply.error.message);
  }
  if (reply.result.exceptionDetails) {
    throw new Error(reply.result.exceptionDetails.exception?.description || 'evaluation error');
  }
  return reply.result.result.value;
}

async function workerSession(cdp) {
  for (let i = 0; i < 40; i++) {
    const target = (await cdp.send('Target.getTargets')).result.targetInfos.find(function (t) {
      return t.type === 'service_worker' && t.url.startsWith('chrome-extension://') && t.url.endsWith('/background.js');
    });
    if (target) {
      const session = (await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).result.sessionId;
      // After a restart the target can exist before the extension API is ready in it.
      for (let j = 0; j < 40; j++) {
        const reply = await cdp.send('Runtime.evaluate', { expression: "typeof chrome !== 'undefined' && typeof chrome.scripting === 'object'", returnByValue: true }, session);
        if (reply.result && reply.result.result && reply.result.result.value === true) {
          return { session: session, extensionId: target.url.split('/')[2] };
        }
        await sleep(150);
      }
    }
    await sleep(250);
  }
  throw new Error('service worker not found');
}

// Opens a page and keeps it open; returns its target id and CDP session.
async function openPage(cdp, address) {
  const targetId = (await cdp.send('Target.createTarget', { url: address })).result.targetId;
  const session = (await cdp.send('Target.attachToTarget', { targetId: targetId, flatten: true })).result.sessionId;
  for (let i = 0; i < 80; i++) {
    const ready = await evaluate(cdp, session, 'location.href === ' + JSON.stringify(address) + " && document.readyState === 'complete'");
    if (ready) {
      return { targetId: targetId, session: session };
    }
    await sleep(100);
  }
  throw new Error('page did not load: ' + address);
}

async function closePage(cdp, page) {
  await cdp.send('Target.closeTarget', { targetId: page.targetId });
}

const MARKER = "({line: getComputedStyle(document.documentElement,'::before').backgroundColor, label: getComputedStyle(document.documentElement,'::after').content})";

// Reads the marker until it equals the expected one or 4 seconds pass. Returns the last reading.
async function markerUntil(cdp, page, expected) {
  let last = null;
  for (let i = 0; i < 40; i++) {
    last = await evaluate(cdp, page.session, MARKER);
    if (last.line === expected.line && last.label === expected.label) {
      return last;
    }
    await sleep(100);
  }
  return last;
}

async function valueUntil(cdp, session, expression, expected) {
  let last = null;
  for (let i = 0; i < 40; i++) {
    last = await evaluate(cdp, session, expression);
    if (JSON.stringify(last) === JSON.stringify(expected)) {
      return last;
    }
    await sleep(150);
  }
  return last;
}

function check(name, assertion) {
  try {
    assertion();
    console.log('PASS  ' + name);
  } catch (error) {
    failed = 1;
    console.log('FAIL  ' + name + '\n      ' + error.message.split('\n').join('\n      '));
  }
}

const RED = 'rgb(220, 38, 38)';
const ORANGE = 'rgb(234, 88, 12)';
const PURPLE = 'rgb(124, 58, 237)';
const NONE = { line: 'rgba(0, 0, 0, 0)', label: 'none' };
const url = function (host) { return 'http://' + host + ':' + WEB_PORT + '/'; };
const REGISTERED = 'chrome.scripting.getRegisteredContentScripts().then(list => list.map(s => s.id + "=" + s.matches.join(",") + "=" + s.js.join(",")).join(" | "))';
const ICON_RULES = 'new Promise(done => chrome.declarativeContent.onPageChanged.getRules(undefined, rules => done(rules.length)))';
const NARROW = "(() => { const wide = []; for (const el of document.querySelectorAll('body *')) { if (el.getClientRects().length === 0) continue; const r = el.getBoundingClientRect(); if (r.right > document.documentElement.clientWidth + 0.5 || r.left < -0.5) wide.push((el.id || el.className || el.tagName) + ' ' + Math.round(r.left) + '..' + Math.round(r.right)); const cs = getComputedStyle(el); if (cs.display !== 'inline' && cs.overflowX !== 'hidden' && el.tagName !== 'SELECT' && el.tagName !== 'INPUT' && el.scrollWidth > el.clientWidth + 1) wide.push((el.id || el.className || el.tagName) + ' overflows ' + el.scrollWidth + '>' + el.clientWidth); } return {page: document.documentElement.scrollWidth, view: document.documentElement.clientWidth, wide: wide}; })()";
const STORED = "chrome.storage.local.get(['labels','marks']).then(x => x)";

try {
  // ---- Separate profile and extension copy: an update keeps the user's data ----
  // Version 0.9.0 is installed, labels and marks are changed, the browser is closed, the
  // version is raised to 1.0.0 and the browser is started again: a real update, which runs
  // onInstalled with reason "update". (chrome.runtime.reload() cannot be used: headless Brave
  // then blocks a command-line extension with ERR_BLOCKED_BY_CLIENT.)
  {
    const updateProfile = join(work, 'profile-update');
    const oldManifest = Object.assign({}, manifest, { version: '0.9.0' });
    writeFileSync(join(extension, 'manifest.json'), JSON.stringify(oldManifest));
    let cdp = await connect(await startBrowser(updateProfile));
    let worker = await workerSession(cdp);
    await valueUntil(cdp, worker.session, "chrome.storage.local.get('labels').then(x => Array.isArray(x.labels))", true);
    await evaluate(cdp, worker.session, "chrome.storage.local.set({labels: [{id: '1', name: 'LIVE', color: '#7c3aed'}, {id: '2', name: 'STAGING', color: '#ea580c'}], marks: {'prod.test': '1', 'stag.test': '2'}})");
    await valueUntil(cdp, worker.session, "chrome.storage.local.get('marks').then(x => Object.keys(x.marks || {}).length)", 2);
    cdp.socket.close();
    await stopBrowser();
    writeFileSync(join(extension, 'manifest.json'), JSON.stringify(manifest));
    cdp = await connect(await startBrowser(updateProfile));
    worker = await workerSession(cdp);
    const expected = JSON.stringify({ version: '1.0.0', labels: ['LIVE', 'STAGING'], marks: { 'prod.test': '1', 'stag.test': '2' } });
    const kept = await valueUntil(cdp, worker.session, "chrome.storage.local.get(null).then(x => JSON.stringify({version: chrome.runtime.getManifest().version, labels: (x.labels || []).map(l => l.name), marks: x.marks}))", expected);
    check('update: labels and labeled sites are kept, default labels are not added again', function () { assert.equal(kept, expected); });
    const prodAfterUpdate = await openPage(cdp, url('prod.test'));
    const updated = await markerUntil(cdp, prodAfterUpdate, { line: PURPLE, label: '"LIVE"' });
    check('update: prod.test shows LIVE', function () { assert.deepEqual(updated, { line: PURPLE, label: '"LIVE"' }); });
    await closePage(cdp, prodAfterUpdate);
    cdp.socket.close();
    await stopBrowser();
  }

  // ---- Session 1 ----
  let cdp = await connect(await startBrowser(profile));
  let worker = await workerSession(cdp);

  const seeded = await valueUntil(cdp, worker.session, "chrome.storage.local.get('labels').then(x => (x.labels || []).map(l => l.id + ':' + l.name + ':' + l.color).join(' '))",
    '1:PRODUCTION:#dc2626 2:STAGING:#ea580c 3:MIRROR:#16a34a 4:DEV:#2563eb');
  check('install creates the four default labels', function () {
    assert.equal(seeded, '1:PRODUCTION:#dc2626 2:STAGING:#ea580c 3:MIRROR:#16a34a 4:DEV:#2563eb');
  });

  await evaluate(cdp, worker.session, "chrome.storage.local.set({marks: {'prod.test': '1', 'stag.test': '2', 'noperm.test': '1', '*.bad': '1', 'odd.test': '99'}})");
  const expectedRegistered = 'marker=*://noperm.test/*,*://prod.test/*,*://stag.test/*=marker.js';
  const registered1 = await valueUntil(cdp, worker.session, REGISTERED, expectedRegistered);
  check('page script registered for valid marks only (invalid host and missing label dropped)', function () {
    assert.equal(registered1, expectedRegistered);
  });
  const rules1 = await valueUntil(cdp, worker.session, ICON_RULES, 2);
  check('toolbar icon rules: one per label in use (2)', function () { assert.equal(rules1, 2); });

  const network = await evaluate(cdp, worker.session, 'fetch(' + JSON.stringify(url('other.test')) + ", {mode: 'no-cors'}).then(() => 'CONNECTED', e => 'BLOCKED ' + e.name)");
  check('CSP blocks network access from the extension', function () { assert.equal(network, 'BLOCKED TypeError'); });

  const extensionPage = await openPage(cdp, 'chrome-extension://' + worker.extensionId + '/popup.html');
  const icon = await evaluate(cdp, extensionPage.session, "import('./icon.js').then(m => { const d = m.drawIcon({name: 'PRODUCTION', color: '#dc2626'}, 32).data; let red = 0, white = 0; for (let i = 0; i < d.length; i += 4) { if (d[i] === 220 && d[i+1] === 38 && d[i+2] === 38 && d[i+3] === 255) red++; if (d[i] > 240 && d[i+1] > 240 && d[i+2] > 240 && d[i+3] > 240) white++; } return {red, white}; })");
  check('toolbar icon is drawn in the label color with a white letter', function () {
    assert.ok(icon.red > 400, 'red pixels ' + icon.red);
    assert.ok(icon.white > 25, 'white pixels ' + icon.white);
  });
  const popup = await evaluate(cdp, extensionPage.session, "new Promise(r => setTimeout(r, 300)).then(() => ({host: document.getElementById('host').textContent, buttons: document.querySelectorAll('#choices button').length, edit: document.getElementById('button-edit').textContent}))");
  check('popup on a non-web page refuses with a message and no label buttons', function () {
    assert.equal(popup.host, "This page can't be marked.");
    assert.equal(popup.buttons, 0);
    assert.equal(popup.edit, 'Edit labels and colors');
  });
  const defaultIcon = await evaluate(cdp, extensionPage.session, "Promise.all([16, 32, 48, 128].map(size => fetch('icons/default-' + size + '.png').then(r => r.blob()).then(b => createImageBitmap(b)).then(bitmap => { const c = new OffscreenCanvas(bitmap.width, bitmap.height); const x = c.getContext('2d'); x.drawImage(bitmap, 0, 0); const d = x.getImageData(0, 0, bitmap.width, bitmap.height).data; const at = (px, py) => Array.from(d.slice((py * bitmap.width + px) * 4, (py * bitmap.width + px) * 4 + 4)); return {size: size, width: bitmap.width, height: bitmap.height, corner: at(0, 0)[3], middle: at(Math.floor(size / 2), Math.floor(size * 0.4)), edge: at(Math.floor(size / 2), 1)}; })))");
  check('default icon: Visual Kreasi mark (dark square, mustard V, transparent corners) at 16/32/48/128 px', function () {
    for (const item of defaultIcon) {
      assert.equal(item.width, item.size, 'width ' + item.size);
      assert.equal(item.height, item.size, 'height ' + item.size);
      assert.equal(item.corner, 0, 'corner alpha at ' + item.size);
      assert.deepEqual(item.middle, [253, 164, 3, 255], 'mustard V at ' + item.size);
      assert.deepEqual(item.edge, [23, 20, 18, 255], 'kokushoku square at ' + item.size);
    }
  });
  await closePage(cdp, extensionPage);

  // Bundled fonts and text contrast of the popup, in the state with label buttons, the
  // permission hint and a message, using a real web address for the active tab.
  const popupProbe = await openPage(cdp, 'chrome-extension://' + worker.extensionId + '/popup.html');
  await closePage(cdp, popupProbe);
  const popupTarget = (await cdp.send('Target.createTarget', { url: 'about:blank' })).result.targetId;
  const popupSession = (await cdp.send('Target.attachToTarget', { targetId: popupTarget, flatten: true })).result.sessionId;
  await cdp.send('Page.enable', {}, popupSession);
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'chrome.tabs.query = async function () { return [{ id: 1, url: ' + JSON.stringify(url('other.test')) + ' }]; };' }, popupSession);
  await cdp.send('Page.navigate', { url: 'chrome-extension://' + worker.extensionId + '/popup.html' }, popupSession);
  const popupState = await valueUntil(cdp, popupSession, "document.readyState === 'complete' && document.querySelectorAll('#choices button').length", 4);
  check('popup on a web page: host and 4 label buttons', function () { assert.equal(popupState, 4); });
  const CONTRAST = `(() => {
    const parse = text => { const m = text.match(/rgba?\\(([^)]+)\\)/); if (!m) return null; const p = m[1].split(',').map(Number); return {r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1}; };
    const lum = c => { const f = v => { v = v / 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
    const background = el => { for (let n = el; n; n = n.parentElement) { const c = parse(getComputedStyle(n).backgroundColor); if (c && c.a === 1) return c; if (c && c.a > 0) return null; } return {r: 254, g: 245, b: 228, a: 1}; };
    const low = [];
    let checked = 0;
    for (const el of document.querySelectorAll('body *')) {
      if (el.closest('[hidden]') || el.disabled === true || el.getClientRects().length === 0) continue;
      const own = Array.from(el.childNodes).some(n => n.nodeType === 3 && n.textContent.trim() !== '') || el.tagName === 'INPUT' || el.tagName === 'SELECT';
      if (!own) continue;
      const fg = parse(getComputedStyle(el).color);
      const bg = background(el);
      if (fg === null || bg === null || fg.a !== 1) { low.push((el.id || el.className || el.tagName) + ' unmeasurable'); continue; }
      const a = lum(fg), b = lum(bg);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      checked++;
      if (ratio < 4.5) low.push((el.id || el.className || el.tagName) + ' ' + ratio.toFixed(2));
    }
    return {checked, low};
  })()`;
  const FONTS = "document.fonts.ready.then(() => ({display: document.fonts.check('600 17px Montserrat'), heavy: document.fonts.check('900 40px Montserrat'), body: document.fonts.check('400 14px \"IBM Plex Sans\"'), bodyBold: document.fonts.check('600 14px \"IBM Plex Sans\"'), loaded: Array.from(document.fonts).filter(f => f.status === 'loaded').map(f => f.family.replace(/\"/g, '') + ' ' + f.weight).sort().join(', ')}))";
  const HIDDEN = "Array.from(document.querySelectorAll('[hidden]')).filter(el => el.getClientRects().length > 0).map(el => el.id || el.className || el.tagName)";
  const popupHidden = await evaluate(cdp, popupSession, HIDDEN);
  check('popup: elements marked hidden take no space (status chip of an unlabeled site)', function () { assert.deepEqual(popupHidden, []); });
  await evaluate(cdp, popupSession, "document.getElementById('message').hidden = false, document.getElementById('message').textContent = 'Saved.', true");
  const popupContrast = await evaluate(cdp, popupSession, CONTRAST);
  check('popup: every visible text has contrast of at least 4.5:1 (' + popupContrast.checked + ' elements)', function () {
    assert.ok(popupContrast.checked >= 10, 'checked ' + popupContrast.checked);
    assert.deepEqual(popupContrast.low, []);
  });
  const popupFonts = await evaluate(cdp, popupSession, FONTS);
  check('popup: Visual Kreasi fonts load from the extension (Montserrat, IBM Plex Sans)', function () {
    assert.equal(popupFonts.display, true);
    assert.equal(popupFonts.body, true);
    assert.match(popupFonts.loaded, /Montserrat 600/);
    assert.match(popupFonts.loaded, /IBM Plex Sans 400/);
  });
  await cdp.send('Target.closeTarget', { targetId: popupTarget });

  const prod = await openPage(cdp, url('prod.test'));
  const prodMarker = await markerUntil(cdp, prod, { line: RED, label: '"PRODUCTION"' });
  check('prod.test: red line + PRODUCTION', function () { assert.deepEqual(prodMarker, { line: RED, label: '"PRODUCTION"' }); });
  const stag = await openPage(cdp, url('stag.test'));
  const stagMarker = await markerUntil(cdp, stag, { line: ORANGE, label: '"STAGING"' });
  check('stag.test: orange line + STAGING', function () { assert.deepEqual(stagMarker, { line: ORANGE, label: '"STAGING"' }); });
  await closePage(cdp, stag);
  for (const host of ['noperm.test', 'other.test']) {
    const page = await openPage(cdp, url(host));
    await sleep(1000);
    const reading = await evaluate(cdp, page.session, MARKER);
    check(host + ': ' + (host === 'noperm.test' ? 'marked but no permission' : 'not marked') + ' -> plain page', function () { assert.deepEqual(reading, NONE); });
    await closePage(cdp, page);
  }

  // ---- Changes show in the open tab without reloading ----
  await evaluate(cdp, worker.session, "chrome.storage.local.get('labels').then(x => chrome.storage.local.set({labels: x.labels.map(l => l.id === '1' ? {id: '1', name: '本番 LIVE', color: '#7c3aed'} : l)}))");
  const renamed = await markerUntil(cdp, prod, { line: PURPLE, label: '"本番 LIVE"' });
  check('live: new name (non-Latin) and color appear without reload', function () { assert.deepEqual(renamed, { line: PURPLE, label: '"本番 LIVE"' }); });
  await evaluate(cdp, worker.session, "chrome.storage.local.get('marks').then(x => chrome.storage.local.set({marks: Object.assign({}, x.marks, {'prod.test': '2'})}))");
  const switched = await markerUntil(cdp, prod, { line: ORANGE, label: '"STAGING"' });
  check('live: switching the label appears without reload', function () { assert.deepEqual(switched, { line: ORANGE, label: '"STAGING"' }); });
  await evaluate(cdp, worker.session, "chrome.storage.local.get('marks').then(x => { const m = Object.assign({}, x.marks); delete m['prod.test']; return chrome.storage.local.set({marks: m}); })");
  const removed = await markerUntil(cdp, prod, NONE);
  check('live: removing the label clears the page without reload', function () { assert.deepEqual(removed, NONE); });
  await evaluate(cdp, worker.session, "chrome.storage.local.get('marks').then(x => chrome.storage.local.set({marks: Object.assign({}, x.marks, {'prod.test': '1'})}))");
  const again = await markerUntil(cdp, prod, { line: PURPLE, label: '"本番 LIVE"' });
  check('live: labeling again appears without reload', function () { assert.deepEqual(again, { line: PURPLE, label: '"本番 LIVE"' }); });
  await evaluate(cdp, prod.session, 'location.reload()');
  await sleep(300);
  await valueUntil(cdp, prod.session, "document.readyState", 'complete');
  const reloaded = await markerUntil(cdp, prod, { line: PURPLE, label: '"本番 LIVE"' });
  check('after reload the page script shows the current label', function () { assert.deepEqual(reloaded, { line: PURPLE, label: '"本番 LIVE"' }); });
  const forged = await evaluate(cdp, worker.session, "chrome.storage.local.get(['labels']).then(x => x.labels.find(l => l.id === '1').name)");
  check('stored name is kept exactly', function () { assert.equal(forged, '本番 LIVE'); });

  // ---- Settings page ----
  const options = await openPage(cdp, 'chrome-extension://' + worker.extensionId + '/options.html');
  const optionsStart = await valueUntil(cdp, options.session, "({labels: document.querySelectorAll('#labels li').length, sites: document.querySelectorAll('#sites li').length})", { labels: 4, sites: 3 });
  check('settings: lists 4 labels and 3 labeled sites', function () { assert.deepEqual(optionsStart, { labels: 4, sites: 3 }); });
  const optionsHidden = await evaluate(cdp, options.session, HIDDEN);
  check('settings: elements marked hidden take no space', function () { assert.deepEqual(optionsHidden, []); });
  const optionsContrast = await evaluate(cdp, options.session, CONTRAST);
  check('settings: every visible text has contrast of at least 4.5:1 (' + optionsContrast.checked + ' elements)', function () {
    assert.ok(optionsContrast.checked >= 20, 'checked ' + optionsContrast.checked);
    assert.deepEqual(optionsContrast.low, []);
  });
  const optionsFonts = await evaluate(cdp, options.session, FONTS);
  check('settings: Montserrat 900 heading and IBM Plex Sans body load from the extension', function () {
    assert.equal(optionsFonts.heavy, true);
    assert.equal(optionsFonts.bodyBold, true);
    assert.match(optionsFonts.loaded, /Montserrat 900/);
    assert.match(optionsFonts.loaded, /IBM Plex Sans 400/);
  });
  const brand = await evaluate(cdp, options.session, "({title: document.title, eyebrow: document.querySelector('.page-eyebrow').textContent, h1: document.querySelector('h1').textContent, logo: document.querySelector('.logotype').naturalWidth > 0, link: document.getElementById('made-by').href, linkText: document.getElementById('made-by').textContent, rel: document.getElementById('made-by').rel})");
  check('settings: Visual Kreasi logotype, title and link to visualkreasi.com', function () {
    assert.deepEqual(brand, { title: 'Visual Kreasi Env Marker settings', eyebrow: 'Settings', h1: 'Env Marker', logo: true, link: 'https://visualkreasi.com/', linkText: 'Made by Visual Kreasi', rel: 'noopener noreferrer' });
  });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false }, options.session);
  await sleep(300);
  const narrow = await evaluate(cdp, options.session, NARROW);
  check('settings at 390 px: no sideways scroll and no element outside the screen or overflowing its box', function () {
    assert.ok(narrow.page <= narrow.view, 'page ' + narrow.page + ' > view ' + narrow.view);
    assert.deepEqual(narrow.wide, []);
  });
  await cdp.send('Emulation.clearDeviceMetricsOverride', {}, options.session);
  await evaluate(cdp, options.session, "document.getElementById('button-add').click()");
  const added = await valueUntil(cdp, options.session, "chrome.storage.local.get('labels').then(x => x.labels.map(l => l.id + ':' + l.name).join(' '))", '1:本番 LIVE 2:STAGING 3:MIRROR 4:DEV 5:NEW LABEL');
  check('settings: "Add a label" adds label 5', function () { assert.equal(added, '1:本番 LIVE 2:STAGING 3:MIRROR 4:DEV 5:NEW LABEL'); });
  const invalid = await evaluate(cdp, options.session, "new Promise(r => setTimeout(r, 300)).then(() => { const rows = document.querySelectorAll('#labels li'); const input = rows[4].querySelector('input[type=text]'); input.value = 'bad\"}name'; input.dispatchEvent(new Event('input')); input.dispatchEvent(new Event('change')); return new Promise(r => setTimeout(r, 400)).then(() => chrome.storage.local.get('labels').then(x => ({stored: x.labels[4].name, errorShown: rows[4].querySelector('.error').hidden === false, invalid: input.getAttribute('aria-invalid')}))); })");
  check('settings: an invalid name is refused with a message and not saved', function () {
    assert.deepEqual(invalid, { stored: 'NEW LABEL', errorShown: true, invalid: 'true' });
  });
  await evaluate(cdp, options.session, "(() => { const rows = document.querySelectorAll('#labels li'); const input = rows[4].querySelector('input[type=text]'); input.value = '  QA  server '; input.dispatchEvent(new Event('input')); input.dispatchEvent(new Event('change')); const color = rows[4].querySelector('input[type=color]'); color.value = '#facc15'; color.dispatchEvent(new Event('change')); })()");
  const renamedInOptions = await valueUntil(cdp, options.session, "chrome.storage.local.get('labels').then(x => x.labels[4].name + ':' + x.labels[4].color)", 'QA server:#facc15');
  check('settings: rename and color change are saved', function () { assert.equal(renamedInOptions, 'QA server:#facc15'); });
  await sleep(300);
  await evaluate(cdp, options.session, "(() => { const row = document.querySelectorAll('#labels li')[1]; row.querySelector('button').click(); })()");
  const question = await evaluate(cdp, options.session, "document.querySelectorAll('#labels li')[1].querySelector('.confirm p').textContent");
  check('settings: deleting a label in use asks first and says how many sites use it', function () {
    assert.equal(question, 'Delete the label STAGING? Sites using it: 1. Their label will be removed too.');
  });
  await evaluate(cdp, options.session, "document.querySelectorAll('#labels li')[1].querySelector('.confirm .danger').click()");
  const afterDelete = await valueUntil(cdp, options.session, STORED + ".then(x => x.labels.map(l => l.id).join(',') + ' / ' + Object.keys(x.marks).sort().join(','))", '1,3,4,5 / noperm.test,prod.test');
  check('settings: deleting the label also removes its sites', function () { assert.equal(afterDelete, '1,3,4,5 / noperm.test,prod.test'); });
  const registered2 = await valueUntil(cdp, worker.session, REGISTERED, 'marker=*://noperm.test/*,*://prod.test/*=marker.js');
  check('page script no longer runs on the removed site', function () { assert.equal(registered2, 'marker=*://noperm.test/*,*://prod.test/*=marker.js'); });
  await closePage(cdp, options);
  await closePage(cdp, prod);
  cdp.socket.close();
  await stopBrowser();

  // ---- Session 2: browser restarted with the same profile ----
  cdp = await connect(await startBrowser(profile));
  worker = await workerSession(cdp);
  const registered3 = await valueUntil(cdp, worker.session, REGISTERED, 'marker=*://noperm.test/*,*://prod.test/*=marker.js');
  check('after a browser restart the page script is registered again', function () { assert.equal(registered3, 'marker=*://noperm.test/*,*://prod.test/*=marker.js'); });
  const prodAfterRestart = await openPage(cdp, url('prod.test'));
  const restarted = await markerUntil(cdp, prodAfterRestart, { line: PURPLE, label: '"本番 LIVE"' });
  check('after a browser restart prod.test still shows its label', function () { assert.deepEqual(restarted, { line: PURPLE, label: '"本番 LIVE"' }); });
  await closePage(cdp, prodAfterRestart);

  // ---- Broken stored data does not break the extension ----
  await evaluate(cdp, worker.session, "chrome.storage.local.set({labels: 'broken', marks: ['x']})");
  const registered4 = await valueUntil(cdp, worker.session, REGISTERED, '');
  const rules4 = await valueUntil(cdp, worker.session, ICON_RULES, 0);
  check('broken data: no page script, no icon rules, no crash', function () { assert.equal(registered4, ''); assert.equal(rules4, 0); });
  cdp.socket.close();
  await stopBrowser();

  // ---- Indonesian text ----
  // Headless Brave on macOS ignores --lang and takes the UI language from the system, so this
  // copy of the extension contains only the Indonesian messages (default_locale "id").
  {
    const extensionId = join(work, 'extension-id');
    cpSync(extension, extensionId, { recursive: true });
    rmSync(join(extensionId, '_locales', 'en'), { recursive: true, force: true });
    writeFileSync(join(extensionId, 'manifest.json'), JSON.stringify(Object.assign({}, manifest, { default_locale: 'id' })));
    cdp = await connect(await startBrowser(join(work, 'profile-id'), extensionId));
    worker = await workerSession(cdp);
    const labelsId = await valueUntil(cdp, worker.session, "chrome.storage.local.get('labels').then(x => (x.labels || []).map(l => l.name).join(' '))", 'PRODUKSI STAGING MIRROR DEV');
    check('Indonesian: default labels PRODUKSI STAGING MIRROR DEV', function () { assert.equal(labelsId, 'PRODUKSI STAGING MIRROR DEV'); });
    await evaluate(cdp, worker.session, "chrome.storage.local.set({marks: {'prod.test': '1', 'sebuah-alamat-web-yang-sangat-panjang-sekali.contoh.test': '2'}})");
    const optionsId = await openPage(cdp, 'chrome-extension://' + worker.extensionId + '/options.html');
    await valueUntil(cdp, optionsId.session, "document.querySelectorAll('#sites li').length", 2);
    const textId = await evaluate(cdp, optionsId.session, "({title: document.title, eyebrow: document.querySelector('.page-eyebrow').textContent, add: document.getElementById('button-add').textContent, madeBy: document.getElementById('made-by').textContent})");
    check('Indonesian: settings page text', function () {
      assert.deepEqual(textId, { title: 'Pengaturan Visual Kreasi Env Marker', eyebrow: 'Pengaturan', add: 'Tambah label', madeBy: 'Dibuat oleh Visual Kreasi' });
    });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false }, optionsId.session);
    await sleep(300);
    const narrowId = await evaluate(cdp, optionsId.session, NARROW);
    check('Indonesian settings at 390 px with a long host: no sideways scroll, nothing outside the screen or overflowing', function () {
      assert.ok(narrowId.page <= narrowId.view, 'page ' + narrowId.page + ' > view ' + narrowId.view);
      assert.deepEqual(narrowId.wide, []);
    });
    const contrastId = await evaluate(cdp, optionsId.session, CONTRAST);
    check('Indonesian settings: contrast of at least 4.5:1 (' + contrastId.checked + ' elements)', function () { assert.deepEqual(contrastId.low, []); });
    await closePage(cdp, optionsId);
    const popupIdTarget = (await cdp.send('Target.createTarget', { url: 'about:blank' })).result.targetId;
    const popupIdSession = (await cdp.send('Target.attachToTarget', { targetId: popupIdTarget, flatten: true })).result.sessionId;
    await cdp.send('Page.enable', {}, popupIdSession);
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'chrome.tabs.query = async function () { return [{ id: 1, url: ' + JSON.stringify(url('prod.test')) + ' }]; };' }, popupIdSession);
    await cdp.send('Page.navigate', { url: 'chrome-extension://' + worker.extensionId + '/popup.html' }, popupIdSession);
    const popupId = await valueUntil(cdp, popupIdSession, "document.readyState === 'complete' && document.getElementById('status-text').textContent", 'Web ini berlabel PRODUKSI.');
    check('Indonesian popup: status of a labeled site', function () { assert.equal(popupId, 'Web ini berlabel PRODUKSI.'); });
    const popupIdLayout = await evaluate(cdp, popupIdSession, "({hidden: Array.from(document.querySelectorAll('[hidden]')).filter(el => el.getClientRects().length > 0).length, wide: Array.from(document.querySelectorAll('body *')).filter(el => el.getClientRects().length > 0 && el.getBoundingClientRect().right > 320.5).map(el => el.id || el.className || el.tagName)})");
    check('Indonesian popup: nothing wider than the 320 px popup', function () { assert.deepEqual(popupIdLayout, { hidden: 0, wide: [] }); });
    cdp.socket.close();
  }
} finally {
  await stopBrowser();
  web.close();
  rmSync(work, { recursive: true, force: true });
}

console.log(failed === 0 ? 'ALL PASSED' : 'SOME FAILED');
process.exit(failed);
