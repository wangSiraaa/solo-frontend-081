// 手术间 / 术式目录的领域常量与现生器。
// 由后台进程（data-worker.js）调用，首屏冷启即在后台铺齐，
// 但调台状态机与撤销包仍只在进入排班墙时懒加载。
import { mulberry32, pick } from './prng.mjs';

export const SLOT_MINUTES = 30;
// 08:00–20:00，半小时一格，共 24 格
export const DAY_START_HOUR = 8;
export const SLOT_COUNT = 24;
// 撤销/重做栈硬上限：有界，防止长期运行无限增长
export const HISTORY_LIMIT = 50;

export const DEPARTMENTS = [
  { id: 'GS', name: '普外科', roomCount: 8, cleanupMin: 30 },
  { id: 'OR', name: '骨科', roomCount: 6, cleanupMin: 45 },
  { id: 'NS', name: '神经外科', roomCount: 6, cleanupMin: 45 },
  { id: 'OB', name: '妇产科', roomCount: 4, cleanupMin: 30 },
  { id: 'UR', name: '泌尿外科', roomCount: 6, cleanupMin: 30 },
  { id: 'TS', name: '胸外科', roomCount: 6, cleanupMin: 60 },
];

const PROCEDURES = {
  GS: ['腹腔镜胆囊切除术', '腹股沟疝修补术', '阑尾切除术', '胃大部切除术', '甲状腺次全切除'],
  OR: ['全髋关节置换术', '脊柱内固定术', '骨折切开复位', '膝关节镜手术', '髓内钉固定术'],
  NS: ['开颅血肿清除术', '脑膜瘤切除术', '脑室腹腔分流术', '动脉瘤夹闭术'],
  OB: ['剖宫产术', '子宫全切术', '卵巢囊肿剥除术', '宫腔镜手术'],
  UR: ['经尿道前列腺电切', '输尿管镜碎石术', '肾部分切除术', '膀胱部分切除术'],
  TS: ['肺叶切除术', '食管癌根治术', '胸腔镜肺大疱切除', '纵隔肿瘤切除术'],
};

const PACKAGE_PREFIX = {
  GS: 'GS-PKG', OR: 'OR-PKG', NS: 'NS-PKG', OB: 'OB-PKG', UR: 'UR-PKG', TS: 'TS-PKG',
};

const SURGEONS = ['王主治', '李主任', '陈副主任', '赵主治', '周主任', '吴主治', '郑主任', '孙主治'];

export function slotToTime(slot) {
  const total = DAY_START_HOUR * 60 + slot * SLOT_MINUTES;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// 生成科室 -> 手术间 -> 术式目录
export function generateCatalog(seed = 20261211) {
  const rand = mulberry32(seed);
  const rooms = [];
  const procedures = {};
  let roomSeq = 1;
  for (const dept of DEPARTMENTS) {
    procedures[dept.id] = PROCEDURES[dept.id].map((name, i) => ({
      code: `${dept.id}-P${String(i + 1).padStart(2, '0')}`,
      name,
      deptId: dept.id,
    }));
    for (let i = 0; i < dept.roomCount; i += 1) {
      rooms.push({
        id: `OR-${String(roomSeq).padStart(2, '0')}`,
        name: `${String(roomSeq).padStart(2, '0')}号手术间`,
        deptId: dept.id,
        deptName: dept.name,
        cleanupMin: dept.cleanupMin,
      });
      roomSeq += 1;
    }
  }
  return { departments: DEPARTMENTS.map(({ id, name }) => ({ id, name })), rooms, procedures };
}

// 现生当日手术表（首屏内容）：每间 1–2 张台，时段互不重叠
export function generateSchedule(catalog, seed = 20261211) {
  const rand = mulberry32(seed ^ 0x9e3779b9);
  const cards = [];
  let cardSeq = 1;
  for (const room of catalog.rooms) {
    let cursor = Math.floor(rand() * 2); // 08:00 或 08:30 起台
    const cardCount = 1 + Math.floor(rand() * 2);
    for (let n = 0; n < cardCount; n += 1) {
      const proc = pick(rand, catalog.procedures[room.deptId]);
      const durationSlots = 2 + Math.floor(rand() * 4); // 1–2.5 小时
      if (cursor + durationSlots >= SLOT_COUNT) break;
      const pkgSeq = 1 + Math.floor(rand() * 6);
      cards.push({
        id: `C${String(cardSeq).padStart(3, '0')}`,
        roomId: room.id,
        startSlot: cursor,
        durationSlots,
        deptId: room.deptId,
        procedureCode: proc.code,
        procedureName: proc.name,
        surgeon: pick(rand, SURGEONS),
        packageCode: `${PACKAGE_PREFIX[room.deptId]}-${String(pkgSeq).padStart(2, '0')}`,
        gen: 1,
      });
      cardSeq += 1;
      cursor += durationSlots + Math.round(room.cleanupMin / SLOT_MINUTES);
    }
  }
  return cards;
}

// 现生无菌器械包库存与中心供应室灭菌合格放行锁
export function generateSupply(catalog, seed = 20261211) {
  const rand = mulberry32(seed ^ 0x51f15e2e);
  const packages = [];
  const seen = new Set();
  for (const room of catalog.rooms) {
    for (let s = 1; s <= 6; s += 1) {
      const code = `${PACKAGE_PREFIX[room.deptId]}-${String(s).padStart(2, '0')}`;
      if (seen.has(code)) continue;
      seen.add(code);
      // 约 15% 的包处于灭菌未放行（封锁）状态
      const released = rand() > 0.15;
      packages.push({
        code,
        deptId: room.deptId,
        stock: released ? Math.floor(rand() * 8) : Math.floor(rand() * 4),
        // released=false 即单核中心供应室灭菌合格放行锁未开
        released,
      });
    }
  }
  return packages;
}
