// 器械配台核销端视图：消费最新排班台次/术式/器械包号/排班代次。
// 进入时固化 view 快照（含 gen），排班一旦升版即显示“过期视图断链”，
// 必须重新拉取最新视图才可签新单；已签单冻结展示，无任何修改入口。
import { SupplyStore, VerifyLedger, VERIFY_REJECT } from '../core/supply.mjs';
import { ScheduleModel } from '../core/schedule-model.mjs';
import { slotToTime } from '../core/catalog.mjs';

const REJECT_TEXT = {
  [VERIFY_REJECT.STER_LOCK]: '中心供应室灭菌合格放行锁未放行，立时拦回',
  [VERIFY_REJECT.OUT_OF_STOCK]: '无菌器械包余量清零，立时拦回',
  [VERIFY_REJECT.STALE_VIEW]: '视图代次已过期，断链拒签（请刷新最新排班）',
  [VERIFY_REJECT.IMMUTABLE]: '已签核销单永远不可改',
  [VERIFY_REJECT.NOT_FOUND]: '台次或器械包不存在',
};

export class VerifyView {
  constructor(container, data) {
    this.container = container;
    this.catalog = data.catalog;
    this.model = new ScheduleModel(data.catalog.rooms, data.cards);
    this.supply = new SupplyStore(data.packages);
    this.ledger = new VerifyLedger(this.model, this.supply);
    this.view = null;
    this._disposed = false;
    this._listeners = [];
    this._renderShell();
    this.refreshView();
  }

  _on(target, type, handler) {
    target.addEventListener(type, handler);
    this._listeners.push({ target, type, handler });
  }

  _renderShell() {
    this.container.innerHTML = `
      <div class="wall-head">
        <div><h2>器械配台核销端</h2>
        <p class="hint">消费最新排班代次；灭菌未放行/包余量清零立即拦回，改台升版后刷新可另签新单，已签单不可改</p></div>
        <div class="wall-actions"><button id="btn-refresh" class="btn">刷新最新排班</button>
        <button id="btn-exit-verify" class="btn btn-ghost">退出核销端</button></div>
      </div>
      <div id="verify-banner" class="conflict-bar" hidden></div>
      <div class="verify-cols">
        <section><h3>待核销台次（当前视图 gen=<span id="view-gen"></span>）</h3>
          <div id="verify-list" class="verify-list"></div></section>
        <section><h3>供应室器械包</h3><div id="supply-list" class="verify-list"></div></section>
        <section><h3>核销台账（只追加 · 不可变）</h3><div id="ledger-list" class="verify-list"></div></section>
      </div>`;
    this._on(this.container.querySelector('#btn-refresh'), 'click', () => this.refreshView());
    this._on(this.container.querySelector('#btn-exit-verify'), 'click', () => this.dispose());
  }

  // 固化最新排班视图；代次变化后旧视图立即断链
  refreshView() {
    this.view = { gen: this.model.gen, takenAt: new Date().toISOString() };
    this._renderAll();
  }

  _renderAll() {
    this._renderBanner();
    this._renderVerifyList();
    this._renderSupply();
    this._renderLedger();
  }

  _renderBanner() {
    const banner = this.container.querySelector('#verify-banner');
    banner.hidden = this.view.gen === this.model.gen;
    if (!banner.hidden) {
      banner.innerHTML = `<span>过期视图：视图 gen=${this.view.gen}，当前排班 gen=${this.model.gen}，链路已断，请刷新</span>`;
    }
    this.container.querySelector('#view-gen').textContent = this.view.gen;
  }

  _renderVerifyList() {
    const el = this.container.querySelector('#verify-list');
    el.innerHTML = '';
    for (const card of this.model.cardList) {
      const pkg = this.supply.get(card.packageCode);
      const row = document.createElement('div');
      row.className = 'verify-row';
      const locked = !pkg?.released;
      const empty = (pkg?.stock ?? 0) <= 0;
      row.innerHTML = `
        <div><strong>${card.id}</strong> <span>${card.roomId} · ${slotToTime(card.startSlot)} · v${card.gen}</span>
        <div class="sub">${card.procedureName} / ${card.surgeon}</div>
        <div class="sub">器械包 ${card.packageCode} · 余量 ${pkg?.stock ?? '-'} ${locked ? '· <b class="bad-text">灭菌锁未放行</b>' : ''}${empty ? ' · <b class="bad-text">已清零</b>' : ''}</div></div>
        <button class="btn btn-small" data-card="${card.id}" ${locked || empty ? 'disabled' : ''}>签核销单</button>`;
      row.querySelector('button').addEventListener('click', () => this._sign(card.id));
      el.appendChild(row);
    }
  }

  _sign(cardId) {
    const res = this.ledger.sign({ gen: this.view.gen, cardId });
    if (!res.ok) {
      const banner = this.container.querySelector('#verify-banner');
      banner.hidden = false;
      banner.innerHTML = `<span>${REJECT_TEXT[res.reason] ?? res.reason}</span>`;
      return;
    }
    this._renderAll();
  }

  _renderSupply() {
    const el = this.container.querySelector('#supply-list');
    el.innerHTML = '';
    for (const pkg of this.supply.list()) {
      const row = document.createElement('div');
      row.className = 'verify-row';
      row.innerHTML = `<div><strong>${pkg.code}</strong>
        <span class="sub">余量 ${pkg.stock} · ${pkg.released ? '灭菌已放行' : '<b class="bad-text">放行锁锁定</b>'}</span></div>`;
      el.appendChild(row);
    }
  }

  _renderLedger() {
    const el = this.container.querySelector('#ledger-list');
    el.innerHTML = '';
    const orders = this.ledger.orders;
    if (!orders.length) {
      el.innerHTML = '<p class="sub">暂无核销单</p>';
      return;
    }
    for (const order of orders) {
      const row = document.createElement('div');
      row.className = 'verify-row locked';
      row.innerHTML = `<div><strong>${order.orderNo}</strong> <span class="sub">${order.cardId} · ${order.packageCode} · 代次 v${order.gen}</span>
        <div class="sub">${order.snapshot.roomId} ${slotToTime(order.snapshot.startSlot)} · ${order.snapshot.procedureName} · 余 ${order.remaining}</div>
        <div class="sub">签于 ${order.signedAt} · 🔒 冻结不可改</div></div>`;
      el.appendChild(row);
    }
  }

  dispose() {
    for (const { target, type, handler } of this._listeners) {
      target.removeEventListener(type, handler);
    }
    this.container.innerHTML = '';
    this._disposed = true;
    this.container.dispatchEvent(new CustomEvent('verify-disposed'));
  }
}
