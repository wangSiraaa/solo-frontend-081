// 排班墙视图：DragSession 状态机的薄 DOM 绑定层。
// 键鼠走同一状态机；临时浮层只有三个单例节点（拖影/占位虚框/目标高亮），
// 任何结束路径都由 _teardownTransients() 同步销毁，杜绝幽灵残留。
import { ScheduleModel, REJECT } from '../core/schedule-model.mjs';
import { History } from '../core/history.mjs';
import { DragSession, DRAG_STATE, END_REASON } from '../core/drag-session.mjs';
import { SLOT_COUNT, slotToTime } from '../core/catalog.mjs';

const REJECT_TEXT = {
  [REJECT.OVERLAP]: '台次时段重叠，拒落',
  [REJECT.CLEANUP]: '洁净间缓冲时段冲突，拒落',
  [REJECT.OUT_OF_BOUNDS]: '滑出网格边界，已取消',
};

export class WallView {
  constructor(container, data) {
    this.container = container;
    this.catalog = data.catalog;
    this.model = new ScheduleModel(data.catalog.rooms, data.cards);
    this.history = new History();
    this.session = new DragSession(this.model, this.history);
    this.focusCardId = data.cards[0]?.id ?? null;
    this._disposed = false;
    this._listeners = [];
    this._transients = null;

    this._bindSession();
    this._renderShell();
    this._bindGlobal();
    this._renderGrid();
    this._renderConflicts();
    this._renderStatus();
  }

  // ---------- 事件托管（便于销毁时整组摘除） ----------
  _on(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    this._listeners.push({ target, type, handler, options });
  }

  _bindSession() {
    this.session.onStart = () => this._setupTransients();
    this.session.onUpdate = (p) => this._paintTransients(p);
    this.session.onEnd = (p) => {
      this._teardownTransients(p);
      if (p.reason === END_REASON.COMMIT || p.reason === END_REASON.NOOP) {
        if (p.cardId) this.focusCardId = p.cardId;
      }
      this._renderGrid();
      this._renderConflicts();
      this._renderStatus();
      this._focusCard();
    };
  }

  // ---------- 骨架 ----------
  _renderShell() {
    this.container.innerHTML = `
      <div class="wall-head">
        <div>
          <h2>当日排班墙 · 网格调台</h2>
          <p class="hint">鼠标拖拽 或 选中卡片后按空格进入键盘挪台（方向键移动，Enter 落台，Esc/Backspace 取消）</p>
        </div>
        <div class="wall-actions">
          <button id="btn-undo" class="btn">撤销 Ctrl+Z</button>
          <button id="btn-redo" class="btn">重做 Ctrl+Shift+Z</button>
          <button id="btn-exit" class="btn btn-ghost">退出排班墙</button>
        </div>
      </div>
      <div id="conflict-bar" class="conflict-bar" hidden></div>
      <div id="toast" class="toast" hidden></div>
      <div class="grid-scroll">
        <div id="grid" class="grid"></div>
      </div>`;
    this.gridEl = this.container.querySelector('#grid');
    this.conflictEl = this.container.querySelector('#conflict-bar');
    this.toastEl = this.container.querySelector('#toast');
    this._on(this.container.querySelector('#btn-undo'), 'click', () => this.undo());
    this._on(this.container.querySelector('#btn-redo'), 'click', () => this.redo());
    this._on(this.container.querySelector('#btn-exit'), 'click', () => this.dispose());
  }

  _renderGrid() {
    const rooms = this.catalog.rooms;
    const colWidth = 64;
    const rowHeight = 56;
    const labelWidth = 168;
    this.gridEl.style.gridTemplateColumns = `${labelWidth}px repeat(${SLOT_COUNT}, ${colWidth}px)`;
    this.gridEl.innerHTML = '';

    const corner = document.createElement('div');
    corner.className = 'grid-corner';
    corner.textContent = '手术间 \\ 时段';
    this.gridEl.appendChild(corner);
    for (let s = 0; s < SLOT_COUNT; s += 1) {
      const h = document.createElement('div');
      h.className = 'slot-head';
      h.textContent = slotToTime(s);
      this.gridEl.appendChild(h);
    }

    this._rowEls = new Map();
    for (const room of rooms) {
      const label = document.createElement('div');
      label.className = 'room-label';
      label.innerHTML = `<strong>${room.name}</strong><span>${room.deptName}</span>`;
      this.gridEl.appendChild(label);
      const row = document.createElement('div');
      row.className = 'room-row';
      row.dataset.roomId = room.id;
      row.style.gridColumn = `2 / ${SLOT_COUNT + 2}`;
      row.style.height = `${rowHeight}px`;
      // 命中检测用的逐格覆盖层
      for (let s = 0; s < SLOT_COUNT; s += 1) {
        const cell = document.createElement('div');
        cell.className = 'cell-hit';
        cell.dataset.roomId = room.id;
        cell.dataset.slot = String(s);
        cell.style.width = `${colWidth}px`;
        row.appendChild(cell);
      }
      this.gridEl.appendChild(row);
      this._rowEls.set(room.id, row);
    }

    this._cardEls = new Map();
    for (const card of this.model.cardList) {
      const el = document.createElement('div');
      el.className = 'card';
      el.tabIndex = 0;
      el.dataset.cardId = card.id;
      el.style.width = `${card.durationSlots * colWidth - 6}px`;
      el.style.left = `${card.startSlot * colWidth + 3}px`;
      el.style.top = '4px';
      el.innerHTML = `<strong>${card.id}</strong><span>${card.procedureName}</span><em>${card.surgeon} · v${card.gen}</em>`;
      this._rowEls.get(card.roomId).appendChild(el);
      this._cardEls.set(card.id, el);
      this._bindCardPointer(el, card);
      this._on(el, 'keydown', (e) => this._onCardKey(e, card));
      this._on(el, 'focus', () => { this.focusCardId = card.id; });
    }
    this._colWidth = colWidth;
  }

  // ---------- 指针通道（应用层自管，禁用原生 HTML5 拖拽） ----------
  _bindCardPointer(el, card) {
    el.draggable = false;
    const start = (clientX, clientY) => {
      this._pointer = { x: clientX, y: clientY, moved: false, cardId: card.id };
    };
    this._on(el, 'pointerdown', (e) => {
      if (e.button !== 0) return;
      el.focus();
      start(e.clientX, e.clientY);
      // 合成事件/无活动指针时浏览器会抛错，静默忽略即可，命中逻辑不依赖捕获
      try { el.setPointerCapture?.(e.pointerId); } catch { /* no active pointer */ }
    });
    this._on(el, 'pointermove', (e) => {
      if (!this._pointer || this._pointer.cardId !== card.id) return;
      this._lastPointerX = e.clientX;
      this._lastPointerY = e.clientY;
      const dx = e.clientX - this._pointer.x;
      const dy = e.clientY - this._pointer.y;
      if (!this._pointer.moved && Math.hypot(dx, dy) < 6) return;
      if (!this.session.isActive && this._pointer) {
        this._pointer.moved = true;
        this.session.start(card.id, 'pointer', this.focusCardId);
      }
      if (this.session.isActive) this._hitFromPoint(e.clientX, e.clientY);
    });
    this._on(el, 'pointerup', () => {
      if (!this._pointer) return;
      const wasDrag = this.session.isActive;
      this._pointer = null;
      if (wasDrag) this._commitOrCancel();
    });
    this._on(el, 'pointercancel', () => {
      this._pointer = null;
      if (this.session.isActive) this.session.abort();
    });
  }

  _hitFromPoint(clientX, clientY) {
    const elBelow = document.elementFromPoint(clientX, clientY);
    const hit = elBelow?.closest?.('.cell-hit, .grid-scroll, #grid');
    if (hit && hit.classList?.contains('cell-hit')) {
      this.session.updateTarget(hit.dataset.roomId, Number(hit.dataset.slot));
      return;
    }
    // 滑出网格：给出越界态，松手即按取消收口
    if (this.session.isActive) {
      this.session.updateTarget('__OUT__', -1);
    }
  }

  _commitOrCancel() {
    if (!this.session.isActive) return;
    const { roomId, startSlot } = this.session.target;
    if (roomId === '__OUT__' || startSlot < 0) {
      this.session.cancel();
    } else {
      this.session.commit(this.focusCardId);
    }
  }

  // ---------- 键盘通道（与指针共用同一状态机） ----------
  _onCardKey(e, card) {
    if (this.session.isActive) {
      if (this.session.cardId !== card.id) return;
      switch (e.key) {
        case 'ArrowLeft': e.preventDefault(); this.session.nudge(0, -1); break;
        case 'ArrowRight': e.preventDefault(); this.session.nudge(0, 1); break;
        case 'ArrowUp': e.preventDefault(); this.session.nudge(-1, 0); break;
        case 'ArrowDown': e.preventDefault(); this.session.nudge(1, 0); break;
        case 'Enter': e.preventDefault(); this.session.commit(this.focusCardId); break;
        case 'Escape': case 'Backspace': e.preventDefault(); this.session.cancel(); break;
        default: break;
      }
      return;
    }
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      this.focusCardId = card.id;
      this.session.start(card.id, 'keyboard', card.id);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      e.shiftKey ? this.redo() : this.undo();
    }
  }

  _bindGlobal() {
    // 失焦/切窗/切标签页：外部中断，瞬时销毁浮层且原台位纹丝不动
    this._on(window, 'blur', () => { if (this.session.isActive) this.session.abort(); });
    this._on(document, 'visibilitychange', () => {
      if (document.visibilityState !== 'visible' && this.session.isActive) this.session.abort();
    });
    this._on(window, 'keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        e.shiftKey ? this.redo() : this.undo();
      }
    });
  }

  // ---------- 临时浮层三件套：单例创建、统一销毁 ----------
  _setupTransients() {
    const ghost = document.createElement('div');
    ghost.className = 'drag-ghost';
    const placeholder = document.createElement('div');
    placeholder.className = 'placeholder';
    const highlight = document.createElement('div');
    highlight.className = 'target-highlight';
    document.body.appendChild(ghost);
    this.gridEl.appendChild(highlight);
    this.gridEl.appendChild(placeholder);
    this._transients = { ghost, placeholder, highlight };
  }

  _paintTransients({ target, plan }) {
    if (!this._transients) return;
    const { ghost, placeholder, highlight } = this._transients;
    const card = this.model.getCard(this.session.cardId);
    const bad = !plan.ok || target.roomId === '__OUT__';
    ghost.classList.toggle('bad', bad);
    highlight.classList.toggle('bad', bad);
    placeholder.classList.toggle('bad', bad);
    ghost.textContent = `${card.id} · ${card.procedureName}`;
    if (target.roomId === '__OUT__') {
      ghost.hidden = false;
      ghost.style.left = `${(this._lastPointerX ?? 0) + 12}px`;
      ghost.style.top = `${(this._lastPointerY ?? 0) + 12}px`;
      highlight.hidden = true;
      placeholder.hidden = true;
      return;
    }
    const row = this._rowEls.get(target.roomId);
    const rowRect = row.getBoundingClientRect();
    const gridRect = this.gridEl.getBoundingClientRect();
    // 离屏（未挂载）容器宽高为 0，跳过几何绘制但保留状态，避免抛错中断状态机
    if (gridRect.width === 0 && gridRect.height === 0) {
      highlight.hidden = true;
      placeholder.hidden = true;
      ghost.hidden = true;
      return;
    }
    ghost.hidden = false;
    const top = rowRect.top - gridRect.top + this.gridEl.scrollTop;
    const left = target.startSlot * this._colWidth;
    highlight.hidden = false;
    highlight.style.left = `${left}px`;
    highlight.style.top = `${top}px`;
    highlight.style.width = `${card.durationSlots * this._colWidth}px`;
    highlight.style.height = `${rowRect.height}px`;
    placeholder.hidden = false;
    placeholder.style.left = `${left + 3}px`;
    placeholder.style.top = `${top + 4}px`;
    placeholder.style.width = `${card.durationSlots * this._colWidth - 6}px`;
    placeholder.style.height = `${rowRect.height - 8}px`;
    const src = this._cardEls.get(card.id);
    if (this.session.mode === 'pointer') {
      const r = src.getBoundingClientRect();
      ghost.style.left = `${r.left}px`;
      ghost.style.top = `${r.top}px`;
      ghost.style.width = `${r.width}px`;
    } else {
      ghost.style.left = `${left + rowRect.left - gridRect.left + 168}px`;
      ghost.style.top = `${top}px`;
      ghost.style.width = `${card.durationSlots * this._colWidth - 6}px`;
    }
  }

  _teardownTransients(payload) {
    if (!this._transients) return;
    for (const el of Object.values(this._transients)) el.remove();
    this._transients = null;
    if (payload?.result && !payload.result.ok && payload.reason === END_REASON.REJECT) {
      const src = this._cardEls.get(payload.cardId);
      src?.classList.add('bounce');
      setTimeout(() => src?.classList.remove('bounce'), 320);
      this._toast(REJECT_TEXT[payload.result.reason] ?? '拒落');
    } else if (payload?.reason === END_REASON.ABORT) {
      this._toast('窗口失焦，调台已中止，浮层已清理');
    } else if (payload?.reason === END_REASON.CANCEL) {
      this._toast('已取消，原台位不变');
    }
  }

  _toast(text) {
    this.toastEl.textContent = text;
    this.toastEl.hidden = false;
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => { this.toastEl.hidden = true; }, 1800);
  }

  // ---------- 撤销/重做：归属、冲突、焦点整体复原 ----------
  undo() {
    const step = this.history.undo();
    if (!step) return { ok: false };
    this.model.applyEntries(step.entries);
    this.focusCardId = step.focus ?? this.focusCardId;
    this._renderGrid();
    this._renderConflicts();
    this._renderStatus();
    this._focusCard();
    return { ok: true, gen: this.model.gen };
  }

  redo() {
    const step = this.history.redo();
    if (!step) return { ok: false };
    this.model.applyEntries(step.entries);
    this.focusCardId = step.focus ?? this.focusCardId;
    this._renderGrid();
    this._renderConflicts();
    this._renderStatus();
    this._focusCard();
    return { ok: true, gen: this.model.gen };
  }

  _focusCard() {
    const el = this._cardEls?.get(this.focusCardId);
    el?.focus({ preventScroll: true });
  }

  _renderConflicts() {
    const conflicts = this.model.listConflicts();
    this.conflictEl.hidden = conflicts.length === 0;
    if (conflicts.length) {
      this.conflictEl.innerHTML = conflicts
        .map((c) => `<span>${c.cardId}：${REJECT_TEXT[c.reason] ?? c.reason}</span>`)
        .join('');
    }
  }

  _renderStatus() {
    this.container.querySelector('#btn-undo').disabled = !this.history.canUndo;
    this.container.querySelector('#btn-redo').disabled = !this.history.canRedo;
  }

  // ---------- 销毁：摘除监听、移除 DOM、断开引用，保证进出多轮可回收 ----------
  dispose() {
    if (this.session.isActive) this.session.abort();
    this._teardownTransients();
    clearTimeout(this._toastTimer);
    for (const { target, type, handler, options } of this._listeners) {
      target.removeEventListener(type, handler, options);
    }
    this.container.innerHTML = '';
    this._disposed = true;
    this.container.dispatchEvent(new CustomEvent('wall-disposed'));
  }
}
