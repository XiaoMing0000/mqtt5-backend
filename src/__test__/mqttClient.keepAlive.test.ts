import { EventEmitter } from 'node:events';
import { Socket } from 'node:net';
import { onTestFinished, vi } from 'vitest';
import type { WebSocket } from 'ws';
import {
  ConnectAckException,
  ConnectAckReasonCode,
  DisconnectReasonCode,
  encodeFourByteInteger,
  encodeUTF8String,
  MemoryManager,
  MqttServer,
  PacketType,
  ProtocolVersion,
  PubAckException,
  PubAckReasonCode,
  type IDisconnectData,
  decodePacket,
} from '../index.js';
import { WebSocketAdapter } from '../websocketAdapter.js';

const clientId = 'device';
const willTopic = 'device/availability';
const willPayload = 'offline';
const keepAliveSeconds = 15;
const deadlineMs = 22_500;

function connectPacket(protocol: ProtocolVersion, keepAlive: number) {
  const body = [
    ...encodeUTF8String('MQTT'),
    protocol,
    0x26, // Clean Session/Start, Will Flag, Will Retain, QoS 0.
    keepAlive >> 8,
    keepAlive & 0xff,
    ...(protocol === ProtocolVersion.V5 ? [0] : []),
    ...encodeUTF8String(clientId),
    ...(protocol === ProtocolVersion.V5 ? [0] : []),
    ...encodeUTF8String(willTopic),
    ...encodeUTF8String(willPayload),
  ];
  return Buffer.from([PacketType.CONNECT << 4, body.length, ...body]);
}

function willConnectPacket(qos: number, willDelayInterval = 0) {
  const willProperties = willDelayInterval > 0 ? [0x18, ...encodeFourByteInteger(willDelayInterval)] : [];
  const body = [
    ...encodeUTF8String('MQTT'),
    ProtocolVersion.V5,
    0x02 | 0x04 | (qos << 3), // Clean Start, Will Flag, Will QoS.
    0,
    0,
    0, // CONNECT properties.
    ...encodeUTF8String(clientId),
    willProperties.length,
    ...willProperties,
    ...encodeUTF8String(willTopic),
    ...encodeUTF8String(willPayload),
  ];
  return Buffer.from([PacketType.CONNECT << 4, body.length, ...body]);
}

/** Records outgoing data without a remote peer to finish a graceful close. */
class TestSocket extends Socket {
  readonly sent: Buffer[] = [];

  constructor() {
    super({ allowHalfOpen: true });
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (err?: Error) => void) {
    this.sent.push(chunk);
    callback();
  }
}

function setup(serverKeepAlive = 0) {
  const manager = new MemoryManager();
  const publish = vi.spyOn(manager, 'publish');
  const broker = new MqttServer(manager, { serverKeepAlive });
  return { broker, manager, publish };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('MQTT Keep Alive', () => {
  test('closes an idle MQTT 3.1.1 connection exactly 1.5 intervals after CONNECT and publishes its Will', async () => {
    const { broker, manager, publish } = setup();
    const socket = new TestSocket();
    const close = vi.fn();
    socket.on('close', close);
    await broker.mqttConnection(socket);
    socket.emit('data', connectPacket(ProtocolVersion.V3_1_1, keepAliveSeconds));
    await vi.advanceTimersByTimeAsync(deadlineMs - 1);
    expect(manager.clientIdentifierManager.size).toBe(1);
    expect(close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(socket.destroyed).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    expect(socket.sent).toHaveLength(1); // CONNACK only; no server DISCONNECT in MQTT 3.1.1.
    expect(manager.clientIdentifierManager.size).toBe(0);
    expect(publish).toHaveBeenCalledExactlyOnceWith(clientId, willTopic, expect.objectContaining({ payload: Buffer.from(willPayload) }));
    expect((await manager.getRetainMessage(willTopic))?.payload).toEqual(Buffer.from(willPayload));
  });

  test('starts the next deadline upon receiving a complete control packet, not on partial bytes', async () => {
    const { broker, manager } = setup();
    const socket = new TestSocket();
    await broker.mqttConnection(socket);
    socket.emit('data', connectPacket(ProtocolVersion.V3_1_1, keepAliveSeconds));

    await vi.advanceTimersByTimeAsync(10_000);
    socket.emit('data', Buffer.from([PacketType.PINGREQ << 4]));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.sent).toHaveLength(1); // CONNACK only until the PINGREQ is complete.
    socket.emit('data', Buffer.from([0]));
    await vi.advanceTimersByTimeAsync(deadlineMs - 1);
    expect(socket.sent[1]).toEqual(Buffer.from([PacketType.PINGRESP << 4, 0]));
    expect(manager.clientIdentifierManager.size).toBe(1);

    socket.emit('data', Buffer.from([PacketType.PINGREQ << 4]));
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.destroyed).toBe(true);
    expect(manager.clientIdentifierManager.size).toBe(0);
  });

  test('terminates a timed-out MQTT 3.1.1 WebSocket and cleans its registration', async () => {
    const { broker, manager } = setup();
    const ws = new EventEmitter();
    const terminate = vi.fn(() => ws.emit('close'));
    const socket = new WebSocketAdapter(Object.assign(ws, { readyState: 1, send: vi.fn(), terminate }) as unknown as WebSocket);
    await broker.mqttConnection(socket);
    ws.emit('message', connectPacket(ProtocolVersion.V3_1_1, keepAliveSeconds));

    await vi.advanceTimersByTimeAsync(deadlineMs);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(manager.clientIdentifierManager.size).toBe(0);
  });

  test('honors the MQTT 5 Server Keep Alive and force-closes if the peer does not close', async () => {
    const { broker, manager } = setup(2);
    const socket = new TestSocket();
    await broker.mqttConnection(socket);
    socket.emit('data', connectPacket(ProtocolVersion.V5, 0));

    await vi.advanceTimersByTimeAsync(2_999);
    expect(socket.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const disconnect = decodePacket(socket.sent[1], ProtocolVersion.V5) as IDisconnectData;
    expect(disconnect.header.reasonCode).toBe(DisconnectReasonCode.KeepAliveTimeout);
    expect(socket.destroyed).toBe(false);

    await vi.advanceTimersByTimeAsync(1000);
    expect(socket.destroyed).toBe(true);
    expect(manager.clientIdentifierManager.size).toBe(0);
  });

  test('leaves Keep Alive disabled for MQTT 3.1.1 with a zero interval', async () => {
    const { broker, manager, publish } = setup(2);
    const socket = new TestSocket();
    await broker.mqttConnection(socket);
    socket.emit('data', connectPacket(ProtocolVersion.V3_1_1, 0));

    await vi.advanceTimersByTimeAsync(60_000);
    expect(manager.clientIdentifierManager.size).toBe(1);
    expect(socket.destroyed).toBe(false);

    socket.emit('data', Buffer.from([PacketType.DISCONNECT << 4, 0]));
    await vi.advanceTimersByTimeAsync(0);
    socket.destroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.clientIdentifierManager.size).toBe(0);
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('MQTT Will Message error handling', () => {
  test('does not publish a Will when connection authentication fails', async () => {
    const { broker, manager, publish } = setup();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => {
      consoleError.mockRestore();
    });
    broker.onConnect(async () => {
      throw new ConnectAckException(ConnectAckReasonCode.NotAuthorized, 'No right to connect.');
    });
    const socket = new TestSocket();
    await broker.mqttConnection(socket);
    socket.emit('data', willConnectPacket(1, 2));
    await vi.advanceTimersByTimeAsync(0);
    const connack = socket.sent[0];
    expect(connack[0] >> 4).toBe(PacketType.CONNACK);
    expect(connack[3]).toBe(ConnectAckReasonCode.NotAuthorized);

    socket.destroy();
    await vi.advanceTimersByTimeAsync(3_000);

    expect(publish).not.toHaveBeenCalled();
    expect(manager.clientIdentifierManager.size).toBe(0);
  });

  test.each([0, 1, 2])('handles a rejected publish hook for an immediate QoS %i Will without an unhandled rejection', async (qos) => {
    const { broker, manager, publish } = setup();
    const error = new PubAckException(PubAckReasonCode.UnspecifiedError, 'invalid device subscription');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => {
      consoleError.mockRestore();
    });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', unhandled);
    });

    broker.onPublish(async () => {
      throw error;
    });
    const socket = new TestSocket();
    await broker.mqttConnection(socket);
    socket.emit('data', willConnectPacket(qos));
    await vi.advanceTimersByTimeAsync(0);
    socket.destroy();
    await vi.advanceTimersByTimeAsync(0);

    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError.mock.calls[0][0]).toBe('Error publishing will message:');
    expect(consoleError.mock.calls[0][1]).toBeInstanceOf(Error);
    expect(unhandled).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(manager.clientIdentifierManager.size).toBe(0);
    expect(socket.sent).toHaveLength(1); // CONNACK only.
  });

  test('handles a rejected publish hook for a delayed Will without an unhandled rejection', async () => {
    const { broker, manager, publish } = setup();
    const error = new PubAckException(PubAckReasonCode.NotAuthorized, 'invalid device subscription');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => {
      consoleError.mockRestore();
    });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', unhandled);
    });

    broker.onPublish(async () => {
      throw error;
    });
    const socket = new TestSocket();
    await broker.mqttConnection(socket);
    socket.emit('data', willConnectPacket(1, 2));
    await vi.advanceTimersByTimeAsync(0);
    socket.destroy();
    await vi.advanceTimersByTimeAsync(1_999);

    expect(consoleError).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(manager.clientIdentifierManager.size).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(consoleError).toHaveBeenCalledWith('Error publishing will message:', error);
    expect(unhandled).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(socket.sent).toHaveLength(1); // CONNACK only.
  });
});
