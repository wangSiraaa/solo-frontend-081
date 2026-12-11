// 后台进程：科室/手术间/术式目录、当日手术表、供应室库存均在 Worker 内现生，
// 主线程首屏只拿到铺齐后的结果，不承担生成开销。
import { generateCatalog, generateSchedule, generateSupply } from '../core/catalog.mjs';

let cache = null;

function buildAll(seed) {
  const catalog = generateCatalog(seed);
  const cards = generateSchedule(catalog, seed);
  const packages = generateSupply(catalog, seed);
  return {
    catalog,
    cards,
    packages,
    builtAt: new Date().toISOString(),
    counts: {
      departments: catalog.departments.length,
      rooms: catalog.rooms.length,
      procedures: Object.values(catalog.procedures).reduce((n, list) => n + list.length, 0),
      cards: cards.length,
      packages: packages.length,
    },
  };
}

self.onmessage = (event) => {
  const { type, reqId, seed } = event.data || {};
  if (type === 'BUILD') {
    cache = buildAll(seed ?? 20261211);
    self.postMessage({ type: 'BUILT', reqId, payload: cache });
    return;
  }
  if (type === 'GET') {
    if (!cache) cache = buildAll(seed ?? 20261211);
    self.postMessage({ type: 'DATA', reqId, payload: cache });
  }
};
