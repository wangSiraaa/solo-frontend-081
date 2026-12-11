// 应用层统一状态机（指针与键盘完全对等）——纯逻辑内核，无 DOM 依赖。
// 不变式：每次 start 必然且只配对一次 end（commit/reject/cancel/abort 四路归一），
// DOM 绑定层在 onEnd 中无条件销毁全部临时浮层，从结构上杜绝幽灵浮层残留。
import { REJECT } from './schedule-model.mjs';

export const DRAG_STATE = Object.freeze({
  IDLE: 'idle',
  DRAGGING: 'dragging',
});

export const END_REASON = Object.freeze({
  COMMIT: 'commit',       // 正常落台
  REJECT: 'reject',       // 冲突/越界拒落，弹回原位
  CANCEL: 'cancel',       // 主动取消（Esc/Backspace/松手于边界外）
  ABORT: 'abort',         // 失焦/visibility/pointercancel 等外部中断
  NOOP: 'noop',           // 原地放下
});

export class DragSession {
  constructor(model, history) {
    this.model = model;
    this.history = history;
    this.state = DRAG_STATE.IDLE;
    this.mode = null; // 'pointer' | 'keyboard'
    this.cardId = null;
    this.target = null; // { roomId, startSlot }
    this.lastPlan = null;
    this.lastEndReason = null;
    // 绑定层注册的钩子；状态机本身不碰 DOM
    this.onStart = null;
    this.onUpdate = null;
    this.onEnd = null;
  }

  get isActive() {
    return this.state === DRAG_STATE.DRAGGING;
  }

  start(cardId, mode, focusBefore = cardId) {
    if (this.isActive) return { ok: false, reason: 'ALREADY_DRAGGING' };
    const card = this.model.getCard(cardId);
    if (!card) return { ok: false, reason: REJECT.NOT_FOUND };
    this.state = DRAG_STATE.DRAGGING;
    this.mode = mode;
    this.cardId = cardId;
    this.target = { roomId: card.roomId, startSlot: card.startSlot };
    this.focusBefore = focusBefore;
    this.lastPlan = { ok: true };
    if (this.onStart) this.onStart({ cardId, mode, target: { ...this.target } });
    return { ok: true };
  }

  updateTarget(roomId, startSlot) {
    if (!this.isActive) return { ok: false, reason: 'NOT_DRAGGING' };
    this.target = { roomId, startSlot };
    const card = this.model.getCard(this.cardId);
    this.lastPlan = this.model.planMove(this.cardId, roomId, startSlot);
    if (this.onUpdate) {
      this.onUpdate({ target: { ...this.target }, plan: this.lastPlan });
    }
    return this.lastPlan;
  }

  // 键盘方向键：按列（时段）/行（手术间）移动，越界钳制在网格内
  nudge(deltaRooms, deltaSlots) {
    if (!this.isActive) return { ok: false, reason: 'NOT_DRAGGING' };
    const rooms = this.model.rooms;
    const idx = Math.max(0, rooms.findIndex((r) => r.id === this.target.roomId));
    const nextIdx = Math.min(rooms.length - 1, Math.max(0, idx + deltaRooms));
    const maxSlot = 24 - this.model.getCard(this.cardId).durationSlots;
    const nextSlot = Math.min(maxSlot, Math.max(0, this.target.startSlot + deltaSlots));
    return this.updateTarget(rooms[nextIdx].id, nextSlot);
  }

  commit(focusAfter = this.cardId) {
    if (!this.isActive) return { ok: false, reason: 'NOT_DRAGGING' };
    const card = this.model.getCard(this.cardId);
    const plan = this.model.planMove(this.cardId, this.target.roomId, this.target.startSlot);
    let reason;
    let result = { ok: false };
    if (plan.noop) {
      reason = END_REASON.NOOP;
      result = { ok: true, noop: true };
    } else if (!plan.ok) {
      reason = END_REASON.REJECT;
      result = plan;
    } else {
      const gen = this.model.applyEntries(plan.entries);
      this.history.push({
        entries: plan.entries,
        focusBefore: this.focusBefore,
        focusAfter,
        genBefore: gen.genBefore,
        genAfter: gen.genAfter,
      });
      reason = END_REASON.COMMIT;
      result = { ok: true, entries: plan.entries, genAfter: gen.genAfter };
    }
    this._finish(reason, result);
    return result;
  }

  cancel() {
    if (!this.isActive) return { ok: false, reason: 'NOT_DRAGGING' };
    const result = { ok: true, canceled: true };
    this._finish(END_REASON.CANCEL, result);
    return result;
  }

  // 失焦等外部中断：与主动取消同走统一收口
  abort() {
    if (!this.isActive) return { ok: false, reason: 'NOT_DRAGGING' };
    const result = { ok: true, aborted: true };
    this._finish(END_REASON.ABORT, result);
    return result;
  }

  _finish(reason, result) {
    const payload = {
      reason,
      cardId: this.cardId,
      mode: this.mode,
      target: { ...this.target },
      result,
    };
    this.lastEndReason = reason;
    this.state = DRAG_STATE.IDLE;
    this.mode = null;
    this.cardId = null;
    this.target = null;
    this.lastPlan = null;
    if (this.onEnd) this.onEnd(payload);
  }
}
