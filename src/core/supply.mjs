// 器械配台核销领域：中心供应室灭菌合格放行锁 + 无菌包余量 + 不可变核销台账。
// 规则（题面）：
//  - 灭菌锁未放行或器械包清零 -> 立时拦回；邻近合格且富余台次照常放核；
//  - 改台升版后可另签新单；已签核销单永远不可改（amend 恒抛错，单据深冻结）；
//  - 过期视图（view.gen 落后于当前排班代次）断链拒签。
export const VERIFY_REJECT = Object.freeze({
  STER_LOCK: 'STER_LOCK',       // 灭菌合格放行锁未开
  OUT_OF_STOCK: 'OUT_OF_STOCK', // 无菌器械包清零
  STALE_VIEW: 'STALE_VIEW',     // 视图代次过期
  NOT_FOUND: 'NOT_FOUND',
  IMMUTABLE: 'IMMUTABLE',       // 已签单不可变更
});

export class SupplyStore {
  constructor(packages) {
    this.packages = new Map(packages.map((p) => [p.code, { ...p }]));
  }

  get(code) {
    const p = this.packages.get(code);
    return p ? { ...p } : null;
  }

  list() {
    return [...this.packages.values()].map((p) => ({ ...p }));
  }

  isReleased(code) {
    return this.packages.get(code)?.released === true;
  }

  stockOf(code) {
    return this.packages.get(code)?.stock ?? 0;
  }

  // 核销放行时扣减余量；未放行/清零由台账层先拦，这里做最后防线
  consume(code) {
    const p = this.packages.get(code);
    if (!p) throw new Error(VERIFY_REJECT.NOT_FOUND);
    if (!p.released) throw new Error(VERIFY_REJECT.STER_LOCK);
    if (p.stock <= 0) throw new Error(VERIFY_REJECT.OUT_OF_STOCK);
    p.stock -= 1;
    return p.stock;
  }
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const k of Object.keys(value)) deepFreeze(value[k]);
  }
  return value;
}

export class VerifyLedger {
  constructor(model, supply) {
    this.model = model;
    this.supply = supply;
    this._orders = [];
    this._seq = 0;
  }

  get orders() {
    // 只暴露冻结副本引用，台账内部数组永不外泄
    return Object.freeze(this._orders.map((o) => o));
  }

  // view: 进入核销端时快照的排班视图 { gen, cardId }
  sign(view) {
    if (!view || typeof view.cardId !== 'string') {
      return { ok: false, reason: VERIFY_REJECT.NOT_FOUND };
    }
    // 过期视图断链：排班已发生任何调台/撤销/重做（代次单调），旧视图即失效
    if (view.gen !== this.model.gen) {
      return { ok: false, reason: VERIFY_REJECT.STALE_VIEW, viewGen: view.gen, currentGen: this.model.gen };
    }
    const card = this.model.cards.get(view.cardId);
    if (!card) return { ok: false, reason: VERIFY_REJECT.NOT_FOUND };
    const pkg = this.supply.get(card.packageCode);
    if (!pkg) return { ok: false, reason: VERIFY_REJECT.NOT_FOUND };
    if (!pkg.released) return { ok: false, reason: VERIFY_REJECT.STER_LOCK, packageCode: pkg.code };
    if (pkg.stock <= 0) return { ok: false, reason: VERIFY_REJECT.OUT_OF_STOCK, packageCode: pkg.code };

    const remaining = this.supply.consume(pkg.code);
    this._seq += 1;
    const order = deepFreeze({
      orderNo: `VX-${new Date().getFullYear()}-${String(this._seq).padStart(4, '0')}`,
      cardId: card.id,
      packageCode: card.packageCode,
      gen: this.model.gen,
      signedAt: new Date().toISOString(),
      snapshot: {
        roomId: card.roomId,
        startSlot: card.startSlot,
        durationSlots: card.durationSlots,
        procedureCode: card.procedureCode,
        procedureName: card.procedureName,
        surgeon: card.surgeon,
        deptId: card.deptId,
      },
      remaining,
    });
    this._orders.push(order);
    return { ok: true, order };
  }

  // 已签核销单永远不可改：任何修改入口一律拒绝
  amend(/* orderNo, patch */) {
    return { ok: false, reason: VERIFY_REJECT.IMMUTABLE };
  }
}
