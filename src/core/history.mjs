// 有界多步撤销/重做：只存增量逆操作，不做任何全量深拷贝，
// 因此栈内存随步数有界（HISTORY_LIMIT），与台次总量解耦。
// 每条记录同时携带焦点前/后位置，回退时连焦点一并精确复原。
import { HISTORY_LIMIT } from './catalog.mjs';

export class History {
  constructor(limit = HISTORY_LIMIT) {
    this.limit = limit;
    this.undoStack = [];
    this.redoStack = [];
  }

  get depth() {
    return this.undoStack.length;
  }

  get canUndo() {
    return this.undoStack.length > 0;
  }

  get canRedo() {
    return this.redoStack.length > 0;
  }

  // record: { entries, focusBefore, focusAfter, genBefore, genAfter }
  push(record) {
    const inverse = record.entries
      .map((e) => ({ cardId: e.cardId, before: { ...e.after }, after: { ...e.before } }))
      .reverse();
    const forward = record.entries.map((e) => ({
      cardId: e.cardId,
      before: { ...e.before },
      after: { ...e.after },
    }));
    this.undoStack.push({
      forward,
      inverse,
      focusBefore: record.focusBefore,
      focusAfter: record.focusAfter,
      genBefore: record.genBefore,
      genAfter: record.genAfter,
    });
    this.redoStack = []; // 新提交使重做分支失效
    if (this.undoStack.length > this.limit) this.undoStack.shift();
  }

  undo() {
    const record = this.undoStack.pop();
    if (!record) return null;
    this.redoStack.push(record);
    return { entries: record.inverse, focus: record.focusBefore, record };
  }

  redo() {
    const record = this.redoStack.pop();
    if (!record) return null;
    this.undoStack.push(record);
    return { entries: record.forward, focus: record.focusAfter, record };
  }

  clear() {
    this.undoStack = [];
    this.redoStack = [];
  }
}
