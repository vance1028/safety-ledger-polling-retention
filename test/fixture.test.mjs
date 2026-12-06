import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { pack, unpack, createBench } from '../tools/fixture.mjs';

const host = '127.0.0.1';
const fixture = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));

async function client({ port, mode }) {
  const udp = mode === 'udp';
  const connection = udp ? createSocket('udp4') : createConnection({ port, host });
  const queue = [];
  connection.on(udp ? 'message' : 'data', unpack(mode, (item) => queue.push(item)));
  if (!udp) await once(connection, 'connect');
  return {
    connection,
    send(object) {
      const buffer = pack(mode, object);
      if (udp) connection.send(buffer, port, host);
      else {
        connection.write(buffer.subarray(0, 1));
        connection.write(buffer.subarray(1));
      }
    },
    async next() {
      const until = Date.now() + 1800;
      while (!queue.length && Date.now() < until) await new Promise((done) => setTimeout(done, 8));
      assert.ok(queue.length, '没有收到设备反馈');
      return queue.shift();
    },
    close() { if (udp) connection.close(); else connection.destroy(); },
  };
}

test('合成设备来件能按公布格式保持内容和顺序', () => {
  const modes = new Map(fixture.devices.map((device) => [device.id, device.mode]));
  let previous = -1;
  for (const event of fixture.events) {
    assert.ok(event[0] >= previous && modes.has(event[1]));
    previous = event[0];
    const mode = modes.get(event[1]);
    const encoded = pack(mode, event);
    const actual = [];
    const read = unpack(mode, (item) => actual.push(item));
    if (mode === 'udp') read(encoded);
    else for (let offset = 0; offset < encoded.length; offset += 9) read(encoded.subarray(offset,offset + 9));
    assert.deepEqual(actual, [event]);
  }
});

test('真实端口支持单端断接、读回和新代次的独立现场来件', async () => {
  const instance = await createBench(fixture);
  const { controller, devices } = instance.addresses;
  const profile = fixture.devices.find((device) => device.mode === 'binary');
  const radioId = fixture.devices.find((device) => device.mode === 'udp').id;
  const ctl = await client({ port: controller, mode: 'line' });
  const radio = await client(devices[radioId]);
  let target = await client(devices[profile.id]);
  try {
    radio.send({ op: 'listen', id: 'register' });
    assert.equal((await radio.next()).type, 'hello');
    ctl.send({ op: 'drop-reply', device: profile.id });
    assert.equal((await ctl.next()).type, 'control');
    const disconnected = once(target.connection, 'close');
    target.send({ op: 'log-observation', id: 'new-inspection' });
    await disconnected;
    target = await client(devices[profile.id]);
    target.send({ op: 'read', id: 'reopen', boot: profile.boot });
    assert.equal((await target.next()).receipts[0].id, 'new-inspection');
    ctl.send({ op: 'inject', device: radioId, kind: 'observation', body: { probe: 'local-22' } });
    await ctl.next();
    assert.equal((await radio.next()).body.probe, 'local-22');
    const rebooted = once(target.connection, 'close');
    ctl.send({ op: 'restart', device: profile.id });
    assert.equal((await ctl.next()).boot, profile.boot + 1);
    await rebooted;
    target = await client(devices[profile.id]);
    target.send({ op: 'read', id: 'old-check', boot: profile.boot });
    const reply = await target.next();
    assert.equal(reply.gap, true);
    assert.deepEqual(reply.receipts, []);
  } finally {
    target.close();
    radio.close();
    ctl.close();
    await instance.close();
  }
});


test('确认回执只能从当期有限槽位读出', async () => {
  const bench = await createBench(fixture);
  const ctl = await client({ port: bench.addresses.controller, mode: 'line' });
  const outside = await client(bench.addresses.devices.outside);
  const shift = await client(bench.addresses.devices.shift);
  try {
    ctl.send({op:'advance',to:35});
    assert.equal((await ctl.next()).type, 'advance');
    outside.send({id:'summary',op:'read'});
    assert.equal((await outside.next()).events.length, 0);
    for (const [connection, slot] of [[outside,2],[outside,3],[shift,'custody']]) {
      connection.send({id:String(slot),op:'read-slot',slot});
      let reply;
      do { reply = await connection.next(); } while (reply.id !== String(slot));
      assert.ok(reply.event);
    }
    outside.send({id:'beyond',op:'read-slot',slot:3});
    assert.equal((await outside.next()).type, 'slot-unavailable');
  } finally {
    outside.close();
    shift.close();
    ctl.close();
    await bench.close();
  }
});
