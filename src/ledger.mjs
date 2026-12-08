// 本地 JSON 台账：每次状态变更原子落盘（tmp + rename），值班台进程重启后可续接。
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export class Ledger {
  constructor(file, state) {
    this.file = file;
    this.state = state;
    this._writeChain = Promise.resolve();
  }

  static async open(file, initialState) {
    let state = null;
    try {
      const raw = await readFile(file, 'utf8');
      state = JSON.parse(raw);
    } catch {
      state = structuredClone(initialState);
    }
    if (!state || state.version !== initialState.version) {
      state = structuredClone(initialState);
    }
    return new Ledger(file, state);
  }

  /** 在同一状态对象上执行变更，随后串行原子持久化；返回 mutator 的返回值。 */
  commit(mutator) {
    const run = Promise.resolve()
      .then(() => mutator(this.state))
      .then((result) => {
        this._writeChain = this._writeChain.then(() => this._persist());
        return this._writeChain.then(() => result);
      });
    // 防止未处理拒绝炸进程；调用方仍可 await 拿到错误。
    run.catch(() => {});
    return run;
  }

  async _persist() {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    await writeFile(tmp, JSON.stringify(this.state, null, 2));
    await rename(tmp, this.file);
  }

  audit(action, detail = {}) {
    this.state.audit.push({ atWall: new Date().toISOString(), clock: this.state.clock, action, detail });
    if (this.state.audit.length > 2000) this.state.audit.splice(0, this.state.audit.length - 2000);
  }
}
