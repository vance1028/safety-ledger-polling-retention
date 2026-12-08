// 终端链路客户端：复用台架 tools/fixture.mjs 的编解码，走真实本机端口。
// line = UTF-8 JSON 换行分隔；binary = 前置两字节大端长度；udp = 一个报文一条 JSON。
// 设备端回应回显请求 id（按 id 配对）；现场控制端回应不带 id（严格一问一答，按 FIFO 配对）。
import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { pack, unpack } from '../tools/fixture.mjs';

export class WireTimeout extends Error {
  constructor(message) { super(message); this.name = 'WireTimeout'; }
}

export class LinkClosed extends Error {
  constructor(message) { super(message); this.name = 'LinkClosed'; }
}

let autoSeq = 0;
export function nextWireId(prefix = 'req') {
  autoSeq += 1;
  return `${prefix}-${process.pid}-${Date.now().toString(36)}-${autoSeq}`;
}

export class DeviceLink {
  /**
   * @param {{id:string, mode?:'line'|'binary'|'udp', port:number, host?:string}} opts
   */
  constructor({ id, mode = 'line', port, host = '127.0.0.1' }) {
    this.id = id;
    this.mode = mode;
    this.port = port;
    this.host = host;
    this.socket = null;
    this.connected = false;
    this.closed = false;
    this.pending = new Map(); // id -> { resolve, reject, timer }（设备端）
    this._queue = []; // 不带 id 的回应（控制端）
    this._queueWaiters = [];
    this.pushListeners = new Set();
    this._feed = null;
  }

  onPush(fn) {
    this.pushListeners.add(fn);
    return () => this.pushListeners.delete(fn);
  }

  async connect() {
    if (this.connected) return this;
    if (this.mode === 'udp') {
      const socket = createSocket('udp4');
      this.socket = socket;
      socket.on('message', (data) => {
        try {
          const msg = JSON.parse(data.toString('utf8'));
          this._route(msg);
        } catch {
          // 无法解码的本地数据报忽略。
        }
      });
      socket.on('error', (err) => this._failAll(err));
      socket.bind(0, this.host);
      await once(socket, 'listening');
      this.connected = true;
      return this;
    }

    const socket = createConnection({ port: this.port, host: this.host });
    this.socket = socket;
    this._feed = unpack(this.mode, (msg) => this._route(msg));
    socket.on('data', (chunk) => {
      try { this._feed(chunk); } catch (err) { this._failAll(err); }
    });
    socket.on('error', (err) => this._failAll(err));
    socket.on('close', () => {
      this.connected = false;
      const err = new LinkClosed(`终端 ${this.id} 连接已关闭`);
      this._failAll(err);
      this._failQueue(err);
    });
    await once(socket, 'connect');
    this.connected = true;
    return this;
  }

  _route(msg) {
    if (msg && typeof msg.id === 'string' && this.pending.has(msg.id)) {
      const waiter = this.pending.get(msg.id);
      clearTimeout(waiter.timer);
      this.pending.delete(msg.id);
      waiter.resolve(msg);
      return;
    }
    // 控制端回应不回显 id：进入 FIFO 队列。
    if (this._queueWaiters.length) {
      const waiter = this._queueWaiters.shift();
      clearTimeout(waiter.timer);
      waiter.resolve(msg);
      return;
    }
    this._queue.push(msg);
    for (const fn of this.pushListeners) {
      try { fn(msg); } catch { /* 推送监听异常不影响链路 */ }
    }
  }

  _failAll(err) {
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.pending.clear();
  }

  _failQueue(err) {
    for (const waiter of this._queueWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this._queueWaiters = [];
    this._queue = [];
  }

  /** 取下一条无 id 配对回应（控制端 FIFO）。 */
  nextMessage({ timeoutMs = 6000 } = {}) {
    if (this._queue.length) return Promise.resolve(this._queue.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this._queueWaiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this._queueWaiters.splice(idx, 1);
        reject(new WireTimeout(`终端 ${this.id} 等待回应超时`));
      }, timeoutMs);
      timer.unref?.();
      this._queueWaiters.push({ resolve, reject, timer });
    });
  }

  /**
   * 发送一条请求并按 id 等待配对回应（设备端协议）。
   * @param {object} message 至少含 id 与 op
   * @param {{timeoutMs?:number}} [opts]
   */
  call(message, { timeoutMs = 6000 } = {}) {
    if (this.closed) return Promise.reject(new LinkClosed(`终端 ${this.id} 已关闭`));
    const id = message.id ?? nextWireId();
    const wire = { ...message, id };
    const payload = pack(this.mode, wire);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new WireTimeout(`终端 ${this.id} 等待 ${wire.op ?? 'request'} 回应超时 (id=${id})`));
        }
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        if (this.mode === 'udp') {
          this.socket.send(payload, this.port, this.host, (err) => {
            if (err) {
              clearTimeout(timer);
              this.pending.delete(id);
              reject(err);
            }
          });
        } else {
          this.socket.write(payload);
        }
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  /** 便捷封装：call({ id?, op, ...fields }) */
  request(op, fields = {}, opts) {
    return this.call({ ...fields, op }, opts);
  }

  async hello() {
    return this.request('hello', { id: nextWireId('hello') });
  }

  async readSlot(slot, { id = nextWireId('slot') } = {}) {
    return this.request('read-slot', { id, slot });
  }

  async readHistory({ boot, after = 0, id = nextWireId('read') } = {}) {
    const fields = { id, after };
    if (boot !== undefined) fields.boot = boot;
    return this.request('read', fields);
  }

  close() {
    this.closed = true;
    const err = new LinkClosed(`终端 ${this.id} 链路主动关闭`);
    this._failAll(err);
    this._failQueue(err);
    try {
      if (this.mode === 'udp') this.socket?.close();
      else this.socket?.destroy();
    } catch { /* 已关闭 */ }
    this.connected = false;
  }
}

/** 现场控制端（固定 JSON 行）：回应不带 id，用 FIFO + 串行链配对。 */
export class ControllerLink extends DeviceLink {
  constructor({ port, host = '127.0.0.1' }) {
    super({ id: 'controller', mode: 'line', port, host });
    this._fifoChain = Promise.resolve();
  }

  call(message, opts) {
    const run = this._fifoChain.then(() => this._callFifo(message, opts));
    this._fifoChain = run.catch(() => {});
    return run;
  }

  async _callFifo(message, { timeoutMs = 8000 } = {}) {
    if (this.closed) throw new LinkClosed('控制端已关闭');
    await this.connect();
    const id = message.id ?? nextWireId('ctl');
    const wire = { ...message, id };
    const reply = this.nextMessage({ timeoutMs });
    this.socket.write(pack('line', wire));
    return reply;
  }

  advance(to) {
    return this.request('advance', { id: nextWireId('ctl-adv'), to });
  }

  inject(device, kind, body) {
    return this.request('inject', { id: nextWireId('ctl-inj'), device, kind, body });
  }

  commands() {
    return this.request('commands', { id: nextWireId('ctl-cmd') });
  }

  clock() {
    return this.request('clock', { id: nextWireId('ctl-clock') });
  }

  restart(device) {
    return this.request('restart', { id: nextWireId('ctl-rst'), device });
  }

  isolate(device) {
    return this.request('isolate', { id: nextWireId('ctl-iso'), device });
  }

  resume(device) {
    return this.request('resume', { id: nextWireId('ctl-res'), device });
  }

  dropReply(device) {
    return this.request('drop-reply', { id: nextWireId('ctl-drop'), device });
  }
}

/** 由台架公布的 addresses 构造链路集合。 */
export function buildLinks(addresses) {
  const devices = new Map();
  for (const [id, info] of Object.entries(addresses.devices ?? {})) {
    devices.set(id, new DeviceLink({ id, mode: info.mode ?? 'line', port: info.port }));
  }
  const controller = addresses.controller != null
    ? new ControllerLink({ port: addresses.controller })
    : null;
  return { controller, devices };
}
