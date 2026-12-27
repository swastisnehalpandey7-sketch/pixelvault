/**
 * Headless check of the admin panel: does it open, is it clickable, does the
 * Games tab scroll, and is the Save button reachable?
 */

import { launch, Cdp } from './cdp';

const BASE = 'http://127.0.0.1:8787';
const ADMIN = { email: 'pswasti63@gmail.com', password: 'Vault@Admin2026' };

const log = (...a: any[]) => console.log(...a);

const main = async () => {
  const { proc, wsUrl } = await launch();
  const cdp = await Cdp.connect(wsUrl);
  await cdp.attachToPage();

  try {
    await cdp.navigate(BASE);

    // Sign in through the same endpoint the app uses, so the cookie is set.
    await cdp.eval(`
      const r = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(${JSON.stringify(ADMIN)})
      });
      sessionStorage.setItem('apex_session_active', '1');
      return r.status;
    `);
    await cdp.navigate(BASE);
    // Wait for the Admin button itself, not merely for a page with buttons in
    // it. Restoring the session is an async /me call, so the signed-out render
    // satisfies a "buttons > 5" check first and the check then raced ahead of
    // the login and reported NO ADMIN BUTTON.
    await cdp.waitFor(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Admin')`);

    // Find the Admin button in the navbar and click it for real.
    const clicked = await cdp.eval(`
      const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Admin');
      if (!btn) return 'NO ADMIN BUTTON';
      const r = btn.getBoundingClientRect();
      const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      btn.click();
      return { rect: { x: r.x, y: r.y, w: r.width, h: r.height }, topEl: top ? top.tagName + '.' + top.className.slice(0, 40) : null };
    `);
    log('admin button click ->', JSON.stringify(clicked));

    await cdp.waitFor(`document.body.innerText.includes('PixelVault Control Panel')`, 8000);
    log('admin panel opened: yes');

    // Is the overlay really viewport-fixed, and is anything covering it?
    const overlay = await cdp.eval(`
      const panel = [...document.querySelectorAll('h2')].find(h => h.textContent.includes('PixelVault Control Panel'));
      const overlay = panel.closest('div');
      const cs = getComputedStyle(overlay);
      const r = overlay.getBoundingClientRect();
      // What actually receives a click in the middle of the panel?
      const cx = r.x + r.width / 2, cy = r.y + 60;
      const hit = document.elementFromPoint(cx, cy);
      return {
        position: cs.position, zIndex: cs.zIndex, inset: { top: r.top, left: r.left, w: r.width, h: r.height },
        viewport: { w: innerWidth, h: innerHeight },
        coversViewport: Math.round(r.width) === innerWidth && Math.round(r.height) === innerHeight,
        hitAtPanelTop: hit ? hit.tagName + ' | ' + (hit.textContent || '').trim().slice(0, 30) : null
      };
    `);
    log('overlay ->', JSON.stringify(overlay, null, 2));

    // Walk every tab and confirm the body renders + the save bar is reachable.
    const tabs = ['Games & Specs', 'Add Game', 'Payment Gateways', 'Orders', 'Reviews', 'Settings'];
    for (const label of tabs) {
      await cdp.eval(`
        const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim().startsWith(${JSON.stringify(label)}));
        b.click();
        return true;
      `);
      await new Promise(r => setTimeout(r, 600));

      const info = await cdp.eval(`
        const body = document.querySelector('.flex-1.overflow-hidden');
        const editor = document.querySelector('.overflow-y-auto');
        const save = [...document.querySelectorAll('button')].find(b => /Save All Changes|Publish Game|Save Gateway|Save Store Settings|Save Credentials/.test(b.textContent));
        const out = {
          bodyText: (body ? body.innerText : '').replace(/\\s+/g, ' ').slice(0, 90),
          scrollables: document.querySelectorAll('.overflow-y-auto').length
        };
        if (editor) {
          out.editor = {
            clientH: editor.clientHeight, scrollH: editor.scrollHeight,
            scrollable: editor.scrollHeight > editor.clientHeight + 1
          };
        }
        if (save) {
          const r = save.getBoundingClientRect();
          const inView = r.top >= 0 && r.bottom <= innerHeight;
          const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
          out.save = {
            text: save.textContent.trim(),
            top: Math.round(r.top), bottom: Math.round(r.bottom),
            inViewport: inView,
            clickable: hit === save || save.contains(hit)
          };
        } else {
          out.save = null;
        }
        return out;
      `);
      log('\n--- tab:', label, '---');
      log(JSON.stringify(info, null, 2));
    }

    // Does the Games tab editor actually scroll to the bottom?
    await cdp.eval(`
      const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim().startsWith('Games & Specs'));
      b.click(); return true;
    `);
    await new Promise(r => setTimeout(r, 500));
    const scrollTest = await cdp.eval(`
      const editor = [...document.querySelectorAll('.overflow-y-auto')].find(e => e.innerText.includes('Save All Changes'));
      if (!editor) return { error: 'editor not found' };
      const before = editor.scrollTop;
      editor.scrollTop = editor.scrollHeight;
      await new Promise(r => setTimeout(r, 250));
      const save = [...editor.querySelectorAll('button')].find(b => b.textContent.includes('Save All Changes'));
      const r = save.getBoundingClientRect();
      return {
        clientH: editor.clientHeight, scrollH: editor.scrollHeight,
        scrolledFrom: before, scrolledTo: editor.scrollTop,
        canScroll: editor.scrollHeight > editor.clientHeight + 1,
        saveTopAfterScroll: Math.round(r.top), saveInView: r.top >= 0 && r.bottom <= innerHeight,
        editorOverflow: getComputedStyle(editor).overflowY
      };
    `);
    log('\n=== Games editor scroll test ===');
    log(JSON.stringify(scrollTest, null, 2));
  } finally {
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
  }
};

main().catch(e => {
  console.error('FAILED:', e);
  process.exit(1);
});
