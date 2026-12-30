import { Socket } from 'node:net';
import { onTestFinished, vi } from 'vitest';
import {
  ConnectAckException,
  ConnectAckReasonCode,
  DisconnectReasonCode,
  encodeUTF8String,
  MemoryManager,
  MqttServer,
  PacketType,
  ProtocolVersion,
  type IDisconnectData,
  decodePacket,
} from '../index.js';

const clientId = 'device';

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

function connectPacket() {
  const body = [...encodeUTF8String('MQTT'), ProtocolVersion.V5, 0x02, 0, 0, 0, ...encodeUTF8String(clientId)];
  return Buffer.from([PacketType.CONNECT << 4, body.length, ...body]);
}

function subscribePacket(topicFilter: string) {
  const body = [0, 1, 0, ...encodeUTF8String(topicFilter), 0];
  return Buffer.from([(PacketType.SUBSCRIBE << 4) | 0x02, body.length, ...body]);
}

function setup() {
  const manager = new MemoryManager();
  const broker = new MqttServer(manager);
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(async () => {
    consoleError.mockRestore();
    await manager.dispose();
  });
  return { broker, manager };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('rejected CONNECT closes the connection', () => {
  test('ends the socket after a non-success CONNACK and ignores packets that raced the connect hook', async () => {
    const { broker, manager } = setup();
    let releaseConnect!: () => void;
    const gate = new Promise<void>((resolve) => (releaseConnect = resolve));
    const subscribeHook = vi.fn();
    broker.onConnect(async () => {
      await gate;
      throw new ConnectAckException(ConnectAckReasonCode.NotAuthorized, 'No right to connect.');
    });
    broker.onSubscribe(subscribeHook);

    const socket = new TestSocket();
    await broker.mqttConnection(socket);
    // CONNECT is still awaiting the application hook when the SUBSCRIBE arrives,
    // reproducing a scanner that pipelines both packets in one segment.
    socket.emit('data', connectPacket());
    socket.emit('data', subscribePacket('#'));
    releaseConnect();
    await vi.advanceTimersByTimeAsync(0);

    const connack = socket.sent[0];
    expect(connack[0] >> 4).toBe(PacketType.CONNACK);
    expect(connack[3]).toBe(ConnectAckReasonCode.NotAuthorized);
    expect(subscribeHook).not.toHaveBeenCalled();
    expect(manager.clientIdentifierManager.size).toBe(0);

    // The queued SUBSCRIBE is rejected by the admission gate, not by the subscribe hook.
    // The rejecting CONNACK must be followed by a closed network connection [MQTT-3.2.2-3].
    socket.destroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.destroyed).toBe(true);
  });

  test('rejects a SUBSCRIBE sent after the rejecting CONNACK without invoking the hook', async () => {
    const { broker, manager } = setup();
    const subscribeHook = vi.fn();
    broker.onConnect(async () => {
      throw new ConnectAckException(ConnectAckReasonCode.NotAuthorized, 'No right to connect.');
    });
    broker.onSubscribe(subscribeHook);

    const socket = new TestSocket();
    await broker.mqttConnection(socket);
    socket.emit('data', connectPacket());
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.sent).toHaveLength(1); // Rejecting CONNACK only.

    // A client that ignores the rejecting CONNACK and keeps sending packets.
    socket.emit('data', subscribePacket('#'));
    await vi.advanceTimersByTimeAsync(0);

    expect(subscribeHook).not.toHaveBeenCalled();
    expect(manager.clientIdentifierManager.size).toBe(0);
    // Only the rejecting CONNACK went out; the transport is destroyed, no further reply.
    expect(socket.sent).toHaveLength(1);
    expect(socket.destroyed).toBe(true);
  });

  test('rejects any non-CONNECT first packet', async () => {
    const { broker, manager } = setup();
    const subscribeHook = vi.fn();
    broker.onSubscribe(subscribeHook);

    const socket = new TestSocket();
    await broker.mqttConnection(socket);
    socket.emit('data', subscribePacket('#'));
    await vi.advanceTimersByTimeAsync(0);

    expect(subscribeHook).not.toHaveBeenCalled();
    expect(manager.clientIdentifierManager.size).toBe(0);
    const disconnect = decodePacket(socket.sent[0], ProtocolVersion.V5) as IDisconnectData;
    expect(disconnect.header.reasonCode).toBe(DisconnectReasonCode.ProtocolError);
    socket.destroy();
    await vi.advanceTimersByTimeAsync(0);
  });

  test('still processes SUBSCRIBE normally after an accepted CONNECT', async () => {
    const { broker, manager } = setup();
    const subscribeHook = vi.fn();
    broker.onSubscribe(subscribeHook);

    const socket = new TestSocket();
    await broker.mqttConnection(socket);
    socket.emit('data', connectPacket());
    await vi.advanceTimersByTimeAsync(0);
    socket.emit('data', subscribePacket('device/status'));
    await vi.advanceTimersByTimeAsync(0);

    expect(subscribeHook).toHaveBeenCalledTimes(1);
    expect(await manager.isSubscribe(clientId, 'device/status')).toBe(true);
    expect(socket.sent[1][0] >> 4).toBe(PacketType.SUBACK);
    socket.destroy();
    await vi.advanceTimersByTimeAsync(0);
  });

  test('rejects a second CONNECT while the first is still awaiting the connect hook', async () => {
    const { broker } = setup();
    let releaseConnect!: () => void;
    const gate = new Promise<void>((resolve) => (releaseConnect = resolve));
    const connectHook = vi.fn(async () => {
      await gate;
    });
    broker.onConnect(connectHook);

    const socket = new TestSocket();
    await broker.mqttConnection(socket);
    socket.emit('data', connectPacket());
    socket.emit('data', connectPacket());
    releaseConnect();
    await vi.advanceTimersByTimeAsync(0);

    // The second CONNECT is a Protocol Error [MQTT-3.1.0-2]; the server closes the
    // connection, which may cut off the first CONNECT's still-pending CONNACK.
    expect(connectHook).toHaveBeenCalledTimes(1);
    const disconnect = decodePacket(socket.sent[0], ProtocolVersion.V5) as IDisconnectData;
    expect(disconnect.header.reasonCode).toBe(DisconnectReasonCode.ProtocolError);
    socket.destroy();
    await vi.advanceTimersByTimeAsync(0);
  });

  test('rejects a second CONNECT after the connection was accepted', async () => {
    const { broker } = setup();
    const connectHook = vi.fn();
    broker.onConnect(connectHook);

    const socket = new TestSocket();
    await broker.mqttConnection(socket);
    socket.emit('data', connectPacket());
    await vi.advanceTimersByTimeAsync(0);
    socket.emit('data', connectPacket());
    await vi.advanceTimersByTimeAsync(0);

    expect(connectHook).toHaveBeenCalledTimes(1);
    expect(socket.sent[0][0] >> 4).toBe(PacketType.CONNACK);
    const disconnect = decodePacket(socket.sent[1], ProtocolVersion.V5) as IDisconnectData;
    expect(disconnect.header.reasonCode).toBe(DisconnectReasonCode.ProtocolError);
    socket.destroy();
    await vi.advanceTimersByTimeAsync(0);
  });
});
