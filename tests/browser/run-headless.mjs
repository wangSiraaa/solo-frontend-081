// 浏览器实机查验驱动（零依赖）：
// 通过 Chrome/Chromium 的远程调试端口 + CDP（Node 内置 WebSocket）驱动，
// 不需要把任何 npm 依赖装进仓库。
//
// 用法：
//   CHROME_BIN=/path/to/chrome node tests/browser/run-headless.mjs
// 可选环境变量：
//   CHROME_LIB   额外 LD_LIBRARY_PATH（无 root 解包 deb 依赖时使用）
//   BASE_URL     默认 http://localhost:8124（需以仓库根为静态根）
//   APP_URL      默认 http://localhost:8123（以 src/ 为根的应用实例）
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { TinyWebSocket } from './tiny-ws.mjs';

// Node 20 无全局 WebSocket，统一用零依赖最小客户端；高版本可直接用全局实现
const WebSocketImpl = globalThis.WebSocket ?? TinyWebSocket;

const CHROME_BIN = process.env.CHROME_BIN;
const CHROME_LIB = process.env.CHROME_LIB ?? '';
const BASE_URL = process.env.BASE_URL ?? 'http://localhost:8124';
const APP_URL = process.env.APP_URL ?? 'http://localhost:8123';
const PORT = 9233;

if (!CHROME_BIN) {
  console.error('请通过 CHROME_BIN 指定 Chrome/Chromium/chrome-headless-shell 可执行文件路径');
  process.exit(2);
}

// 一个 WebSocket 上的扁平 CDP 会话：按 sessionId 分流请求/事件
class FlatCDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.sessions = new Map(); // sessionId -> { pending, events }
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (!msg.sessionId) return; // 浏览器级消息忽略
      const s = this.sessions.get(msg.sessionId);
      if (!s) return;
      if (msg.id && s.pending.has(msg.id)) {
        const { resolve, reject } = s.pending.get(msg.id);
        s.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      } else if (msg.method) {
        s.events.push(msg);
      }
    });
  }

  async createPageSession() {
    const { targetId } = await this._browserSend('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this._browserSend('Target.attachToTarget', { targetId, flatten: true });
    const session = { id: sessionId, pending: new Map(), events: [], pageErrors: [] };
    this.sessions.set(sessionId, session);
    return {
      sessionId,
      send: (method, params = {}) => this._sessionSend(session, method, params),
      eval: (expression) => this._eval(session, expression),
      pageErrors: session.pageErrors,
    };
  }

  _raw(payload) {
    return new Promise((resolve, reject) => {
      if (payload.id) {
        // 浏览器级请求单独挂在默认桶
        this._browserPending ??= new Map();
        this._browserPending.set(payload.id, { resolve, reject });
      }
      this.ws.send(JSON.stringify(payload));
    });
  }

  _browserSend(method, params = {}) {
    const id = ++this.seq;
    this._browserPending ??= new Map();
    return new Promise((resolve, reject) => {
      this._browserPending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  _sessionSend(session, method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      session.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, sessionId: session.id }));
    });
  }

  async _eval(session, expression) {
    const r = await this._sessionSend(session, 'Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, timeout: 120000,
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    }
    return r.result.value;
  }
}

async function getWsUrl() {
  for (let i = 0; i < 50; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      return (await res.json()).webSocketDebuggerUrl;
    } catch {
      await sleep(200);
    }
  }
  throw new Error('Chrome 远程调试端口未就绪');
}

const chrome = spawn(CHROME_BIN, [
  `--remote-debugging-port=${PORT}`,
  '--headless=new',
  '--no-sandbox',
  '--disable-gpu',
  '--enable-precise-memory-info',
  '--js-flags=--expose-gc',
  '--window-size=1600,1000',
  'about:blank',
], { env: { ...process.env, LD_LIBRARY_PATH: `${CHROME_LIB}:${process.env.LD_LIBRARY_PATH ?? ''}` } });
chrome.stderr.on('data', () => { /* headless 启动噪声 */ });

let exitCode = 0;
try {
  const ws = new WebSocketImpl(await getWsUrl());
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  const cdp = new FlatCDP(ws);
  // 浏览器级响应分流
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && !msg.sessionId && cdp._browserPending?.has(msg.id)) {
      const { resolve, reject } = cdp._browserPending.get(msg.id);
      cdp._browserPending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    }
  });

  const page = await cdp.createPageSession();
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Runtime.exceptionThrown') {
      page.pageErrors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    }
  });

  // 1) 主应用实机链路
  await page.send('Page.navigate', { url: APP_URL + '/' });
  await sleep(1500);
  const homeDepts = await page.eval(`document.querySelectorAll('.dept-card').length`);
  await page.eval(`document.querySelector('#nav-wall').click()`);
  await sleep(800);
  const wallCards = await page.eval(`document.querySelectorAll('#grid .card').length`);
  const appProbe = await page.eval(`(async () => {
    const card = document.querySelector('#grid .card');
    card.focus();
    card.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    const ghostOn = document.querySelectorAll('.drag-ghost').length;
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    const ghostEsc = document.querySelectorAll('.drag-ghost,.placeholder,.target-highlight').length;
    card.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    window.dispatchEvent(new Event('blur'));
    const ghostBlur = document.querySelectorAll('.drag-ghost,.placeholder,.target-highlight').length;
    return { ghostOn, ghostEsc, ghostBlur };
  })()`);
  await page.eval(`document.querySelector('#btn-exit').click()`);
  await sleep(400);
  const backHome = await page.eval(`document.querySelectorAll('.dept-card').length`);
  console.log('应用链路：', JSON.stringify({ homeDepts, wallCards, appProbe, backHome }));

  // 2) 综合查验台（__ROOT__ 需在导航前注入，用 addScriptToEvaluateOnNewDocument）
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__ROOT__='/src'` });
  await page.send('Page.navigate', { url: BASE_URL + '/tests/browser/runner.html' });
  await sleep(500);
  await page.eval(`document.querySelector('#run').click()`);
  const result = await page.eval(`new Promise((resolve) => {
    const t = setInterval(() => {
      if (window.__TEST_RESULT__) { clearInterval(t); resolve(window.__TEST_RESULT__); }
    }, 300);
  })`);
  for (const r of result.results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'} - ${r.name}${r.detail ? ' | ' + r.detail : ''}`);
  }
  console.log(`\n浏览器查验：${result.passed}/${result.total} 通过；页面异常 ${page.pageErrors.length} 条`);
  if (result.passed !== result.total || page.pageErrors.length) exitCode = 1;
  ws.close();
} catch (err) {
  console.error('驱动异常：', err);
  exitCode = 2;
} finally {
  chrome.kill();
  process.exit(exitCode);
}
