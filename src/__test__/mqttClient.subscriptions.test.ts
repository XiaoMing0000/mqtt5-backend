import { Socket } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { onTestFinished, vi } from 'vitest';
import {
  encodeUTF8String,
  MemoryManager,
  MqttServer,
  ProtocolVersion,
  SubscribeAckException,
  SubscribeAckReasonCode,
  UnsubscribeAckException,
  UnsubscribeAckReasonCode,
} from '../index.js';

async function setup(version = ProtocolVersion.V5) {
  const manager = new MemoryManager();
  const broker = new MqttServer(manager);
  const socket = new Socket();
  const write = vi.spyOn(socket, 'write').mockReturnValue(true);
  onTestFinished(async () => {
    socket.destroy();
    await manager.dispose();
  });

  const properties = version === ProtocolVersion.V5 ? [0] : [];
  async function send(type: number, body: number[]) {
    socket.emit('data', Buffer.from([type, body.length, ...body]));
    await setImmediate();
  }
  async function connect() {
    await broker.mqttConnection(socket);
    await send(0x10, [...encodeUTF8String('MQTT'), version, 2, 0, 0, ...properties, ...encodeUTF8String('device')]);
    write.mockClear();
  }
  const subscribe = (...topics: string[]) => send(0x82, [0, 1, ...properties, ...topics.flatMap((topic, i) => [...encodeUTF8String(topic), i % 3])]);
  const unsubscribe = (...topics: string[]) => send(0xa2, [0, 2, ...properties, ...topics.flatMap((topic) => [...encodeUTF8String(topic)])]);
  const subscriptions = (...topics: string[]) => Promise.all(topics.map((topic) => manager.isSubscribe('device', topic)));
  return { broker, manager, write, connect, subscribe, unsubscribe, subscriptions };
}

describe('per-filter subscription hooks', () => {
  test('checks each filter before retained delivery and sends a single ordered SUBACK', async () => {
    const { broker, manager, write, connect, subscribe, subscriptions } = await setup();
    const matchRetained = vi.spyOn(manager, 'matchRetainMessage');
    const seen: unknown[] = [];
    broker.onSubscribe(async (data) => {
      seen.push([data.payload, data.options.qos, data.payloads]);
      if (data.payload === 'limited') throw new SubscribeAckException(SubscribeAckReasonCode.QuotaExceeded);
      return data.payload !== 'denied';
    });
    await connect();
    const topics = ['denied', 'allowed', 'limited', 'last'];
    await subscribe(...topics);
    expect(seen).toEqual(topics.map((topicFilter, i) => [topicFilter, i % 3, [{ topicFilter, options: expect.objectContaining({ qos: i % 3 }) }]]));
    expect(matchRetained.mock.calls.map(([topic]) => topic)).toEqual(['allowed', 'last']);
    expect(await subscriptions(...topics)).toEqual([false, true, false, true]);
    expect(write).toHaveBeenCalledExactlyOnceWith(Buffer.from([0x90, 7, 0, 1, 0, 0x80, 1, 0x97, 0]));
  });

  test('keeps only rejected subscriptions and sends a single ordered UNSUBACK', async () => {
    const { broker, write, connect, subscribe, unsubscribe, subscriptions } = await setup();
    const seen: unknown[] = [];
    broker.onUnsubscribe(async (data) => {
      seen.push([data.payload, data.payloads]);
      if (data.payload === 'locked') throw new UnsubscribeAckException(UnsubscribeAckReasonCode.ImplementationSpecificError);
      return data.payload !== 'denied';
    });
    await connect();
    const topics = ['first', 'denied', 'locked', 'last'];
    await subscribe(...topics);
    write.mockClear();
    await unsubscribe(...topics);
    expect(seen).toEqual(topics.map((topic) => [topic, [topic]]));
    expect(await subscriptions(...topics)).toEqual([false, true, true, false]);
    expect(write).toHaveBeenCalledExactlyOnceWith(Buffer.from([0xb0, 7, 0, 2, 0, 0, 0x80, 0x83, 0]));
  });

  test('uses MQTT 3.1.1 failure codes and an identifier-only UNSUBACK', async () => {
    const { broker, write, connect, subscribe, unsubscribe, subscriptions } = await setup(ProtocolVersion.V3_1_1);
    broker.onSubscribe(async (data) => data.payload !== 'denied');
    broker.onUnsubscribe(async () => false);
    await connect();
    await subscribe('denied', 'allowed');
    await unsubscribe('allowed');
    expect(await subscriptions('denied', 'allowed')).toEqual([false, true]);
    expect(write.mock.calls).toEqual([[Buffer.from([0x90, 4, 0, 1, 0x80, 1])], [Buffer.from([0xb0, 2, 0, 2])]]);
  });
});
