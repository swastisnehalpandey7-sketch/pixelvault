/**
 * Minimal Chrome DevTools Protocol driver (no puppeteer available).
 * Used to check the admin panel renders, is clickable and scrolls.
 */

type PendingCall = { resolve: (v: any) => void; reject: (e: Error) => void };

export const launch = async (port = 9333) => {
  const { spawn } = await import('node:child_process');
  const proc = spawn('/usr/bin/chromium', [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--hide-scrollbars',
    '--window-size=1440,900',
    `--remote-debugging-port=${port}`,
    '--user-data-dir=/tmp/opencode/chrome-profile',
    'about:blank'
  ], { stdio: 'ignore' });

  let wsUrl = '';
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      const json = await res.json();
      wsUrl = json.webSocketDebuggerUrl;
      if (wsUrl) break;
    } catch {
      /* not up yet */
    }
    await new Promise(r => setTimeout(r, 250));
  }
  if (!wsUrl) throw new Error('chromium did not expose a devtools endpoint');
  return { proc, wsUrl };
};

export class Cdp {
  private ws: WebSocket;
  private id = 0;
  // An in-flight call needs both callbacks, not a bare resolver — the type
  // said otherwise, which is why reading them back off the map was an error.
  private pending = new Map<number, PendingCall>();
  sessionId?: string;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }

  static async connect(wsUrl: string) {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      ws.addEventListener('open', () => res(), { once: true });
      ws.addEventListener('error', () => rej(new Error('ws error')), { once: true });
    });
    return new Cdp(ws);
  }

  send(method: string, params: any = {}, sessionId?: string) {
    const id = ++this.id;
    return new Promise<any>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  async attachToPage() {
    const { targetInfos } = await this.send('Target.getTargets');
    const page = targetInfos.find((t: any) => t.type === 'page');
    const { sessionId } = await this.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    this.sessionId = sessionId;
    return sessionId;
  }

  cmd(method: string, params: any = {}) {
    return this.send(method, params, this.sessionId);
  }

  /** Evaluate an async expression in the page and return its JSON value. */
  async eval<T = any>(expression: string): Promise<T> {
    const res = await this.cmd('Runtime.evaluate', {
      expression: `(async () => { ${expression} })()`,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      throw new Error('page exception: ' + JSON.stringify(res.exceptionDetails.exception?.description || res.exceptionDetails.text));
    }
    return res.result.value as T;
  }

  async navigate(url: string) {
    await this.cmd('Page.enable');
    await this.cmd('Page.navigate', { url });
    await this.waitFor('document.readyState === "complete"');
  }

  async waitFor(expr: string, timeoutMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        const ok = await this.eval(`return !!(${expr});`);
        if (ok) return true;
      } catch {
        /* page may be mid-navigation */
      }
      await new Promise(r => setTimeout(r, 150));
    }
    throw new Error('timed out waiting for: ' + expr);
  }
}
