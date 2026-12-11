// 排班领域模型：纯逻辑、零 DOM 依赖，浏览器与 Node 同构运行。
// 设计要点：
//  1. 格位索引 Map<cellKey, cardId>，落点/冲突判定 O(1)；
//  2. 冲突标记不进撤销栈——每次渲染由 listConflicts() 确定性重算，
//     逆操作天然复原标记，日志保持极小；
//  3. 排班代次 gen 单调递增、绝不复用，撤销/重做同样产生新代次，
//     保证已签核销单永远不可能“回到当前代次”被二次修改。
import { SLOT_COUNT } from './catalog.mjs';

export const REJECT = Object.freeze({
  OUT_OF_BOUNDS: 'OUT_OF_BOUNDS',   // 拖出视口/网格边界
  OVERLAP: 'OVERLAP',               // 台次时段重叠
  CLEANUP: 'CLEANUP',               // 洁净间缓冲时段冲突
  NOT_FOUND: 'NOT_FOUND',
});

export function cellKey(roomId, slot) {
  return `${roomId}#${slot}`;
}

export class ScheduleModel {
  constructor(rooms, cards) {
    this.rooms = rooms;
    this.roomById = new Map(rooms.map((r) => [r.id, r]));
    this.cards = new Map(cards.map((c) => [c.id, { ...c }]));
    this.gen = 1;
    this._index = new Map();
    for (const card of this.cards.values()) this._indexCard(card);
  }

  _indexCard(card) {
    for (let s = card.startSlot; s < card.startSlot + card.durationSlots; s += 1) {
      this._index.set(cellKey(card.roomId, s), card.id);
    }
  }

  _unindexCard(card) {
    for (let s = card.startSlot; s < card.startSlot + card.durationSlots; s += 1) {
      this._index.delete(cellKey(card.roomId, s));
    }
  }

  get cardList() {
    return [...this.cards.values()];
  }

  getCard(cardId) {
    const card = this.cards.get(cardId);
    return card ? { ...card } : null;
  }

  // 返回占用该格的卡片（任一时段覆盖即算）
  cardAt(roomId, slot) {
    const id = this._index.get(cellKey(roomId, slot));
    return id ? this.cards.get(id) : null;
  }

  // 判定 card 落到 (roomId, startSlot) 是否合法；ignoreIds 用于交换时互斥排除
  canPlace(card, roomId, startSlot, ignoreIds = new Set()) {
    if (!this.roomById.has(roomId)) return { ok: false, reason: REJECT.OUT_OF_BOUNDS };
    if (startSlot < 0 || startSlot + card.durationSlots > SLOT_COUNT) {
      return { ok: false, reason: REJECT.OUT_OF_BOUNDS };
    }
    const cleanupSlots = Math.round(this.roomById.get(roomId).cleanupMin / 30);
    const endSlot = startSlot + card.durationSlots;
    for (const other of this.cards.values()) {
      if (other.id === card.id || ignoreIds.has(other.id) || other.roomId !== roomId) continue;
      const otherEnd = other.startSlot + other.durationSlots;
      const overlap = startSlot < otherEnd && other.startSlot < endSlot;
      if (overlap) return { ok: false, reason: REJECT.OVERLAP, conflictCardId: other.id };
      if (other.startSlot >= endSlot && other.startSlot < endSlot + cleanupSlots) {
        return { ok: false, reason: REJECT.CLEANUP, conflictCardId: other.id };
      }
      if (startSlot >= otherEnd && startSlot < otherEnd + cleanupSlots) {
        return { ok: false, reason: REJECT.CLEANUP, conflictCardId: other.id };
      }
    }
    return { ok: true };
  }

  // 预演一次调台：合法则返回可提交的 relocate 条目（单移或双卡交换），否则返回拒落原因
  planMove(cardId, roomId, startSlot) {
    const card = this.cards.get(cardId);
    if (!card) return { ok: false, reason: REJECT.NOT_FOUND };
    if (card.roomId === roomId && card.startSlot === startSlot) return { ok: true, noop: true };

    const occupant = this.cardAt(roomId, startSlot);
    if (!occupant) {
      const check = this.canPlace(card, roomId, startSlot);
      if (!check.ok) return check;
      return {
        ok: true,
        entries: [{ cardId, before: { roomId: card.roomId, startSlot: card.startSlot }, after: { roomId, startSlot } }],
      };
    }

    // 落点被占：尝试整卡交换，双向校验，任一不合法即整笔拒落
    const ignore = new Set([card.id, occupant.id]);
    const checkA = this.canPlace(card, occupant.roomId, occupant.startSlot, ignore);
    if (!checkA.ok) return checkA;
    const checkB = this.canPlace(occupant, card.roomId, card.startSlot, ignore);
    if (!checkB.ok) return checkB;
    return {
      ok: true,
      entries: [
        { cardId, before: { roomId: card.roomId, startSlot: card.startSlot }, after: { roomId: occupant.roomId, startSlot: occupant.startSlot } },
        { cardId: occupant.id, before: { roomId: occupant.roomId, startSlot: occupant.startSlot }, after: { roomId: card.roomId, startSlot: card.startSlot } },
      ],
    };
  }

  // 应用一组 relocate 条目（提交、撤销、重做共用同一条窄路径），返回代次迁移记录
  applyEntries(entries) {
    const genBefore = this.gen;
    for (const e of entries) {
      const card = this.cards.get(e.cardId);
      this._unindexCard(card);
      card.roomId = e.after.roomId;
      card.startSlot = e.after.startSlot;
      card.gen = this.gen + 1;
      this._indexCard(card);
    }
    this.gen += 1;
    return { genBefore, genAfter: this.gen };
  }

  // 全量冲突重算：撤销后无需任何额外标记复原逻辑
  listConflicts() {
    const out = [];
    for (const card of this.cards.values()) {
      const check = this.canPlace(card, card.roomId, card.startSlot);
      if (!check.ok) out.push({ cardId: card.id, reason: check.reason, conflictCardId: check.conflictCardId });
    }
    return out;
  }
}
