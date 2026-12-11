// 首屏应用：冷启只呈现各科室当日手术表；
// 排班墙（wall-view）与核销端（verify-view）均在用户进入时才动态 import，
// 对应代码不计入初载体积。
const viewRoot = document.querySelector('#view-root');
const navButtons = document.querySelectorAll('.nav-btn');
const worker = new Worker(new URL('./workers/data-worker.js', import.meta.url), { type: 'module' });

let data = null;
let active = null;

function requestWorker(type) {
  return new Promise((resolve) => {
    const reqId = Math.random().toString(36).slice(2);
    const handler = (event) => {
      if (event.data.reqId === reqId) {
        worker.removeEventListener('message', handler);
        resolve(event.data.payload);
      }
    };
    worker.addEventListener('message', handler);
    worker.postMessage({ type, reqId, seed: 20261211 });
  });
}

async function bootstrap() {
  const loading = document.querySelector('#loading');
  loading.textContent = '后台进程正在现生科室 / 手术间 / 术式目录…';
  data = await requestWorker('BUILD');
  loading.hidden = true;
  renderHome();
  document.querySelector('#home-meta').textContent =
    `${data.counts.departments} 个科室 · ${data.counts.rooms} 间手术室 · ${data.counts.cards} 张台 · ${data.counts.packages} 种器械包`;
}

function renderHome() {
  const byDept = new Map(data.catalog.departments.map((d) => [d.id, { ...d, rooms: [], cards: [] }]));
  for (const room of data.catalog.rooms) byDept.get(room.deptId).rooms.push(room);
  for (const card of data.cards) byDept.get(card.deptId).cards.push(card);
  viewRoot.innerHTML = [...byDept.values()]
    .map((dept) => `
      <section class="dept-card">
        <header><h3>${dept.name}</h3><span>${dept.rooms.length} 间手术室 · ${dept.cards.length} 张台</span></header>
        <table>
          <thead><tr><th>台号</th><th>手术间</th><th>起台</th><th>时长</th><th>术式</th><th>主刀</th><th>器械包</th></tr></thead>
          <tbody>
            ${dept.cards
              .slice()
              .sort((a, b) => a.roomId.localeCompare(b.roomId) || a.startSlot - b.startSlot)
              .map((c) => {
                const room = data.catalog.rooms.find((r) => r.id === c.roomId);
                const total = 8 * 60 + c.startSlot * 30;
                const time = `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
                return `<tr><td>${c.id}</td><td>${room.name}</td><td>${time}</td><td>${c.durationSlots * 30} 分钟</td>
                  <td>${c.procedureName}</td><td>${c.surgeon}</td><td>${c.packageCode}</td></tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </section>`)
    .join('');
}

async function enterWall() {
  setNav('wall');
  viewRoot.innerHTML = '<p class="loading">懒加载调台状态机与撤销包…</p>';
  const { WallView } = await import('./ui/wall-view.mjs');
  // 每次进入都基于最新数据重建；退出即整体回收
  data = await requestWorker('GET');
  onDisposed('wall-disposed');
  active = new WallView(viewRoot, data);
  viewRoot.dataset.disposeEvent = 'wall-disposed';
}

async function enterVerify() {
  setNav('verify');
  viewRoot.innerHTML = '<p class="loading">懒加载器械核销端…</p>';
  const { VerifyView } = await import('./ui/verify-view.mjs');
  data = await requestWorker('GET');
  onDisposed('verify-disposed');
  active = new VerifyView(viewRoot, data);
  viewRoot.dataset.disposeEvent = 'verify-disposed';
}

function setNav(name) {
  for (const btn of navButtons) btn.classList.toggle('active', btn.dataset.nav === name);
}

// 视图退出的唯一收口：dispose 同步派发 *-disposed 事件后由这里统一回首页，
// 视图内退出按钮与顶部“当日手术表”导航走同一条路径，杜绝双重渲染。
function onDisposed(eventName) {
  viewRoot.addEventListener(eventName, () => {
    active = null;
    delete viewRoot.dataset.disposeEvent;
    setNav('home');
    renderHome();
  }, { once: true });
}

function exitActive() {
  const current = active;
  if (!current) { setNav('home'); renderHome(); return; }
  current.dispose(); // 同步触发 onDisposed 注册的回调
}

document.querySelector('#nav-home').addEventListener('click', () => exitActive());
document.querySelector('#nav-wall').addEventListener('click', () => enterWall());
document.querySelector('#nav-verify').addEventListener('click', () => enterVerify());

bootstrap();
