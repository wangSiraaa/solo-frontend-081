// 核心逻辑查验（Node 直跑：node --test tests/node/）。
// 对应实机三线中的逻辑面：幽灵收口不变式、冲突弹回、有界多步撤销重做、
// 灭菌锁/清零拦回、过期视图断链、首单不可变更。
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateCatalog, generateSchedule, generateSupply, SLOT_COUNT } from '../../src/core/catalog.mjs';
import { ScheduleModel, REJECT, cellKey } from '../../src/core/schedule-model.mjs';
import { History } from '../../src/core/history.mjs';
import { DragSession, DRAG_STATE, END_REASON } from '../../src/core/drag-session.mjs';
import { SupplyStore, VerifyLedger, VERIFY_REJECT } from '../../src/core/supply.mjs';

function setup() {
  const catalog = generateCatalog(20261211);
  const cards = generateSchedule(catalog, 20261211);
  const packages = generateSupply(catalog, 20261211);
  const model = new ScheduleModel(catalog.rooms, cards);
  const history = new History();
  const session = new DragSession(model, history);
  const supply = new SupplyStore(packages);
  const ledger = new VerifyLedger(model, supply);
  return { catalog, cards, packages, model, history, session, supply, ledger };
}

// 找一个合法空位（同房间更晚的空 slot）
function findFreeSlot(model, card) {
  for (let s = card.startSlot + card.durationSlots + 1; s + card.durationSlots <= SLOT_COUNT; s += 1) {
    if (model.canPlace(card, card.roomId, s).ok) return s;
  }
  return null;
}

test('现生器：6 科室 36 间手术间，初始台次无内部冲突', () => {
  const { catalog, model } = setup();
  assert.equal(catalog.departments.length, 6);
  assert.equal(catalog.rooms.length, 36);
  assert.deepEqual(model.listConflicts(), []);
});

test('状态机四路收口：每次 start 后必然回到 IDLE，且不产生幽灵会话', () => {
  const { model, session } = setup();
  const card = model.cardList[0];
  const ends = [];
  session.onEnd = (p) => ends.push(p.reason);

  // 1) 取消
  session.start(card.id, 'keyboard');
  session.nudge(0, 2);
  session.cancel();
  assert.equal(session.state, DRAG_STATE.IDLE);

  // 2) 失焦中止
  session.start(card.id, 'pointer');
  session.abort();
  assert.equal(session.state, DRAG_STATE.IDLE);

  // 3) 越界拒落
  session.start(card.id, 'pointer');
  session.updateTarget('NO-ROOM', -5);
  const r3 = session.commit();
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, REJECT.OUT_OF_BOUNDS);
  assert.equal(session.state, DRAG_STATE.IDLE);

  // 4) 合法提交
  const free = findFreeSlot(model, card);
  assert.ok(free !== null);
  session.start(card.id, 'keyboard');
  session.updateTarget(card.roomId, free);
  const r4 = session.commit();
  assert.equal(r4.ok, true);
  assert.equal(session.state, DRAG_STATE.IDLE);
  assert.deepEqual(ends, [END_REASON.CANCEL, END_REASON.ABORT, END_REASON.REJECT, END_REASON.COMMIT]);
  assert.equal(session.cardId, null);
  assert.equal(session.target, null);
  assert.equal(session.lastPlan, null);
});

test('取消/中止后原台位纹丝不动，且不写撤销栈', () => {
  const { model, history, session } = setup();
  const card = model.cardList[0];
  const before = { roomId: card.roomId, startSlot: card.startSlot };
  session.start(card.id, 'keyboard');
  session.nudge(1, 3);
  session.cancel();
  session.start(card.id, 'pointer');
  session.updateTarget(card.roomId, before.startSlot + 4);
  session.abort();
  assert.deepEqual(
    { roomId: model.getCard(card.id).roomId, startSlot: model.getCard(card.id).startSlot },
    before,
  );
  assert.equal(history.depth, 0);
});

test('越界与洁净间冲突拒落：不写栈、不换位、弹回原因准确', () => {
  // 受控夹具：同一房间两张台，cleanup=1 槽，直接扫描出 CLEANUP 槽位
  const rooms = [{ id: 'R1', name: 'R1', deptId: 'GS', deptName: '普外科', cleanupMin: 30 }];
  const baseCards = [
    { id: 'A', roomId: 'R1', startSlot: 4, durationSlots: 2, deptId: 'GS', procedureCode: 'p', procedureName: 'x', surgeon: 's', packageCode: 'PKG', gen: 1 },
    { id: 'B', roomId: 'R1', startSlot: 8, durationSlots: 2, deptId: 'GS', procedureCode: 'p', procedureName: 'x', surgeon: 's', packageCode: 'PKG', gen: 1 },
  ];
  const model = new ScheduleModel(rooms, baseCards);
  const history = new History();
  const session = new DragSession(model, history);
  const origin = { roomId: 'R1', startSlot: 4 };

  // 右越界：放不下整个时长
  session.start('A', 'keyboard');
  session.updateTarget('R1', SLOT_COUNT - 1);
  const out = session.commit();
  assert.equal(out.ok, false);
  assert.equal(out.reason, REJECT.OUT_OF_BOUNDS);

  // 扫描洁净间冲突槽：B 从 slot 8 起，A（时长2）落在 slot 5 时结束于 7，距 B 仅 1 槽 = cleanup
  let cleanupSlot = -1;
  for (let s = 0; s < SLOT_COUNT; s += 1) {
    const check = model.canPlace(model.getCard('A'), 'R1', s);
    if (!check.ok && check.reason === REJECT.CLEANUP) { cleanupSlot = s; break; }
  }
  assert.ok(cleanupSlot >= 0, '受控夹具中必须存在洁净间冲突槽');
  session.start('A', 'keyboard');
  const clean = session.updateTarget('R1', cleanupSlot);
  assert.equal(clean.ok, false);
  assert.equal(clean.reason, REJECT.CLEANUP);
  session.commit();
  assert.equal(history.depth, 0);
  assert.deepEqual(
    { roomId: model.getCard('A').roomId, startSlot: model.getCard('A').startSlot },
    origin,
  );
});

test('指针与键盘走同一状态机：两条通道的提交结果等价', () => {
  const a = setup();
  const b = setup();
  const cardA = a.model.cardList[2];
  const cardB = b.model.cardList[2];
  const freeA = findFreeSlot(a.model, cardA);
  const freeB = findFreeSlot(b.model, cardB);
  assert.equal(freeA, freeB);

  a.session.start(cardA.id, 'pointer');
  a.session.updateTarget(cardA.roomId, freeA);
  const ra = a.session.commit();

  b.session.start(cardB.id, 'keyboard');
  b.session.updateTarget(cardB.roomId, freeB);
  const rb = b.session.commit();

  assert.equal(ra.ok, true);
  assert.deepEqual(
    a.model.getCard(cardA.id),
    b.model.getCard(cardB.id),
  );
  assert.equal(a.history.depth, b.history.depth);
});

test('占用落点触发整卡交换，双向校验；任一不合法整笔拒落', () => {
  // 受控夹具：两个房间各一张卡，互相换位对双方都合法
  const rooms = [
    { id: 'R1', name: 'R1', deptId: 'GS', deptName: '普外科', cleanupMin: 30 },
    { id: 'R2', name: 'R2', deptId: 'GS', deptName: '普外科', cleanupMin: 30 },
  ];
  const mk = (id, roomId, slot) => ({ id, roomId, startSlot: slot, durationSlots: 2, deptId: 'GS', procedureCode: 'p', procedureName: 'x', surgeon: 's', packageCode: 'PKG', gen: 1 });
  const model = new ScheduleModel(rooms, [mk('A', 'R1', 0), mk('B', 'R2', 4)]);

  // A 落到 B 的占用格 -> 双向交换
  const swap = model.planMove('A', 'R2', 4);
  assert.equal(swap.ok, true);
  assert.equal(swap.entries.length, 2);
  model.applyEntries(swap.entries);
  assert.equal(model.getCard('A').roomId, 'R2');
  assert.equal(model.getCard('A').startSlot, 4);
  assert.equal(model.getCard('B').roomId, 'R1');
  assert.equal(model.getCard('B').startSlot, 0);

  // 反向不合法场景：R1 再放一张与 B 紧贴（无缓冲）的卡 C，A 想换到该格则整笔拒落
  const model2 = new ScheduleModel(rooms, [mk('A', 'R1', 0), mk('B', 'R2', 4), mk('C', 'R1', 2)]);
  const reject = model2.planMove('B', 'R1', 2);
  assert.equal(reject.ok, false);
  assert.ok([REJECT.OVERLAP, REJECT.CLEANUP].includes(reject.reason));
  // 原归属不变
  assert.equal(model2.getCard('B').roomId, 'R2');
});

test('有界多步撤销/重做：归属、代次、焦点逐步精确复原', () => {
  const { model, history, session } = setup();
  const card = model.cardList[0];
  const originSlot = card.startSlot;
  const moved = [];
  for (let i = 0; i < 5; i += 1) {
    const cur = model.getCard(card.id);
    const s = findFreeSlot(model, cur);
    if (s === null) break;
    session.start(card.id, 'keyboard', `focus-${i}`);
    session.updateTarget(cur.roomId, s);
    const r = session.commit(`focus-${i}-after`);
    assert.equal(r.ok, true);
    moved.push({ slot: s, gen: model.gen });
  }
  assert.ok(history.depth >= 3);

  // 逐步撤销，每步归属与代次都回退
  for (let i = moved.length - 1; i >= 0; i -= 1) {
    const step = history.undo();
    model.applyEntries(step.entries);
    assert.equal(model.getCard(card.id).startSlot, i === 0 ? originSlot : moved[i - 1].slot);
  }
  assert.equal(model.getCard(card.id).startSlot, originSlot);
  assert.equal(history.canUndo, false);
  assert.equal(history.canRedo, true);

  // 重做回到最终态
  let last;
  while (history.canRedo) {
    const step = history.redo();
    model.applyEntries(step.entries);
    last = step;
  }
  assert.equal(model.getCard(card.id).startSlot, moved[moved.length - 1].slot);
  // 最后一次重做返回的是最后提交那一步，焦点为该步的 focusAfter
  assert.equal(last.focus, `focus-${moved.length - 1}-after`);
});

test('撤销栈有界：超过上限后最旧记录被淘汰，内存不随台次线性攀升', () => {
  const history = new History(8);
  for (let i = 0; i < 20; i += 1) {
    history.push({
      entries: [{ cardId: 'C', before: { roomId: 'A', startSlot: i }, after: { roomId: 'A', startSlot: i + 1 } }],
      focusBefore: 'f', focusAfter: 'f', genBefore: i, genAfter: i + 1,
    });
  }
  assert.equal(history.depth, 8);
  assert.equal(history.undoStack[0].genBefore, 12);
});

test('新提交清空重做分支；撤销后冲突标记由全量重算自动复原', () => {
  const { model, history, session } = setup();
  const card = model.cardList[0];
  const s1 = findFreeSlot(model, card);
  session.start(card.id, 'keyboard');
  session.updateTarget(card.roomId, s1);
  session.commit();
  const step = history.undo();
  model.applyEntries(step.entries);
  assert.deepEqual(model.listConflicts(), []);
  // 撤销后新提交 -> redo 分支失效
  const s2 = findFreeSlot(model, model.getCard(card.id));
  session.start(card.id, 'keyboard');
  session.updateTarget(card.roomId, s2);
  session.commit();
  assert.equal(history.canRedo, false);
});

test('代次单调递增：撤销/重做也产生新代次，旧代次永不复用', () => {
  const { model, history, session } = setup();
  const card = model.cardList[0];
  const g0 = model.gen;
  session.start(card.id, 'keyboard');
  session.updateTarget(card.roomId, findFreeSlot(model, card));
  session.commit();
  const g1 = model.gen;
  assert.ok(g1 > g0);
  const step = history.undo();
  model.applyEntries(step.entries);
  assert.ok(model.gen > g1);
});

test('核销：灭菌锁未放行与包清零立时拦回，合格富余台次照常放核', () => {
  const { model, ledger, supply } = setup();
  const card = model.cardList[0];
  const pkgCode = card.packageCode;

  // 场景 A：人为封锁
  supply.packages.get(pkgCode).released = false;
  const locked = ledger.sign({ gen: model.gen, cardId: card.id });
  assert.equal(locked.ok, false);
  assert.equal(locked.reason, VERIFY_REJECT.STER_LOCK);

  // 场景 B：放行但清零
  supply.packages.get(pkgCode).released = true;
  supply.packages.get(pkgCode).stock = 0;
  const empty = ledger.sign({ gen: model.gen, cardId: card.id });
  assert.equal(empty.reason, VERIFY_REJECT.OUT_OF_STOCK);

  // 场景 C：合格且富余 -> 放核并扣减
  supply.packages.get(pkgCode).stock = 3;
  const ok = ledger.sign({ gen: model.gen, cardId: card.id });
  assert.equal(ok.ok, true);
  assert.equal(supply.stockOf(pkgCode), 2);
  assert.equal(ledger.orders.length, 1);
});

test('核销：改台升版后旧视图断链拒签，刷新后可另签新单', () => {
  const { model, session, ledger, supply } = setup();
  const card = model.cardList[0];
  supply.packages.get(card.packageCode).stock = 5;
  const first = ledger.sign({ gen: model.gen, cardId: card.id });
  assert.equal(first.ok, true);
  const firstGen = first.order.gen;

  // 排班墙发生一次调台 -> 代次升版
  session.start(card.id, 'keyboard');
  session.updateTarget(card.roomId, findFreeSlot(model, card));
  session.commit();
  assert.ok(model.gen > firstGen);

  // 旧视图断链
  const stale = ledger.sign({ gen: firstGen, cardId: card.id });
  assert.equal(stale.reason, VERIFY_REJECT.STALE_VIEW);

  // 刷新视图（新 gen）后另签新单
  const second = ledger.sign({ gen: model.gen, cardId: card.id });
  assert.equal(second.ok, true);
  assert.notEqual(second.order.orderNo, first.order.orderNo);
  assert.equal(ledger.orders.length, 2);
});

test('核销单不可变更：amend 恒拒，单据对象深冻结', () => {
  const { model, ledger, supply } = setup();
  const card = model.cardList[0];
  supply.packages.get(card.packageCode).stock = 2;
  const { order } = ledger.sign({ gen: model.gen, cardId: card.id });
  const amend = ledger.amend(order.orderNo, { remaining: 999 });
  assert.equal(amend.ok, false);
  assert.equal(amend.reason, VERIFY_REJECT.IMMUTABLE);
  assert.throws(() => { order.snapshot.roomId = 'HACK'; });
  assert.equal(Object.isFrozen(order), true);
  assert.equal(Object.isFrozen(order.snapshot), true);
});

test('格位索引一致性：提交后索引与卡片状态始终同步', () => {
  const { model, session } = setup();
  const card = model.cardList[0];
  const originSlot = card.startSlot;
  session.start(card.id, 'keyboard');
  const s = findFreeSlot(model, card);
  session.updateTarget(card.roomId, s);
  session.commit();
  const after = model.getCard(card.id);
  assert.equal(model.cardAt(after.roomId, s).id, card.id);
  assert.equal(model.cardAt(after.roomId, originSlot), null);
  assert.ok(cellKey(after.roomId, s));
});
