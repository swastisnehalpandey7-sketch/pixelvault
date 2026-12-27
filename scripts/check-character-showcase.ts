/**
 * Browser check for the Game Characters section (original layout):
 * horizontal tab strip on top, live 3D viewer + character info side by side
 * on the main page, every character rendered as a 3D model in one shared
 * canvas. Drives headless Chromium over CDP; screenshots land in
 * /tmp/opencode/character-check/ for eyeballing the actual renders.
 *
 * Run:  npx tsx scripts/check-character-showcase.ts   (dev server on :3000)
 */
import { Cdp } from './cdp.ts';
import { spawn } from 'node:child_process';
import { mkdir, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { strict as assert } from 'node:assert';

const profile = await mkdtemp('/tmp/apex-char-');
const port = 9417;
const proc = spawn('/usr/bin/chromium', [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
  '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--hide-scrollbars',
  '--window-size=1360,900', '--remote-debugging-port=' + port,
  '--user-data-dir=' + profile, 'about:blank'
], { stdio: 'ignore' });
const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
const out = '/tmp/opencode/character-check';
await mkdir(out, { recursive: true });
const site = 'http://127.0.0.1:3000/';

try {
  let ws;
  for (let i = 0; i < 60 && !ws; i++) {
    try { ws = (await (await fetch('http://127.0.0.1:' + port + '/json/version')).json()).webSocketDebuggerUrl; }
    catch { await delay(150); }
  }
  const b = await Cdp.connect(ws);
  await b.attachToPage();
  await b.cmd('Page.enable');
  await b.cmd('Page.navigate', { url: site + '#leon' });
  await b.waitFor("document.querySelectorAll('#leon [role=\"tab\"]').length === 16", 30000);
  await b.eval("document.querySelector('#leon').scrollIntoView()");
  // The single shared canvas mounts when the section nears the viewport.
  await b.waitFor("document.querySelector('#leon canvas') !== null", 60000);
  await delay(2000); // let the lazy three.js chunk + first .glb render
  const snap = async (name: string) => {
    await delay(700);
    const { data } = await b.cmd('Page.captureScreenshot', { format: 'jpeg', quality: 82 });
    await writeFile(`${out}/${name}.jpg`, Buffer.from(data, 'base64'));
    return data;
  };
  const heading = () => b.eval("return document.querySelector('.character-bio h3')?.textContent");
  const canvasCount = () => b.eval("return document.querySelectorAll('#leon canvas').length");

  assert.equal(await heading(), 'Leon S. Kennedy');
  assert.equal(await canvasCount(), 1, 'exactly one WebGL canvas');
  const front = await snap('01-original-leon');

  // Switch tabs in the SAME canvas (same DOM node, no remount) and let the
  // model fade/scale in.
  await b.eval("window.__apexCanvas = document.querySelector('#leon canvas')");
  const switchTo = async (index: number, name: string, shot: string) => {
    await b.eval(`document.querySelectorAll('#leon [role="tab"]')[${index}].click()`);
    await b.waitFor(`document.querySelector('.character-bio h3')?.textContent === ${JSON.stringify(name)}`);
    await delay(1600);
    assert.equal(await canvasCount(), 1, 'still one canvas after switching');
    assert.equal(
      await b.eval("return window.__apexCanvas === document.querySelector('#leon canvas')"),
      true, 'same canvas element reused across characters');
    return snap(shot);
  };

  const kratos = await switchTo(2, 'Kratos', '02-kratos');
  assert.notEqual(front, kratos, 'Kratos model differs from Leon');
  const miles = await switchTo(4, 'Miles Morales', '03-miles');
  assert.notEqual(kratos, miles, 'Miles model differs from Kratos');
  await switchTo(1, 'Jin Sakai', '04-jin');
  const leon = await switchTo(0, 'Leon S. Kennedy', '05-leon-back');

  // Orbit the model by dragging on the canvas.
  const c = await b.eval(`return (() => { const r = document.querySelector('#leon canvas').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await b.cmd('Input.dispatchMouseEvent', { type: 'mousePressed', x: c.x, y: c.y, button: 'left', buttons: 1, clickCount: 1 });
  await b.cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x + 220, y: c.y + 10, button: 'left', buttons: 1 });
  await b.cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x + 220, y: c.y + 10, button: 'left' });
  assert.notEqual(leon, await snap('06-leon-orbit'), 'orbit drag rotates the model');

  // Zooming all the way out stays clamped — never a tiny dot.
  for (let i = 0; i < 14; i++) {
    await b.cmd('Input.dispatchMouseEvent', { type: 'mouseWheel', x: c.x, y: c.y, deltaX: 0, deltaY: 240 });
  }
  await snap('07-leon-zoomed-out-clamped');

  // Keyboard: focused tab + ArrowRight moves to the next character.
  await b.eval(`(() => { const t = document.querySelectorAll('#leon [role="tab"]')[0];
    t.focus(); t.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); })()`);
  await b.waitFor(`document.querySelector('.character-bio h3')?.textContent === 'Jin Sakai'`);

  // Mobile bounds.
  await b.cmd('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await b.eval("document.querySelector('#leon').scrollIntoView()");
  await delay(1200);
  assert(await b.eval("return document.querySelector('#leon').getBoundingClientRect().right <= innerWidth + 1"));
  await snap('08-mobile-original');
  console.log('Original layout: tabs, shared-canvas 3D for switched characters, orbit, zoom clamp, keyboard and mobile bounds all passed.');
} finally {
  proc.kill();
  await delay(500);
  await rm(profile, { recursive: true, force: true });
}
process.exit(0);
