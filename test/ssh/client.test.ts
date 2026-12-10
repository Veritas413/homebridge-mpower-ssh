import { EventEmitter } from 'events';
import { SSHClient } from '../../src/ssh/client';
import { Logger } from '../../src/logger';

jest.mock('ssh2', () => ({ Client: jest.fn() }));
import { Client } from 'ssh2';

class FakeClient extends EventEmitter {
  connect = jest.fn();
  end = jest.fn();
  exec = jest.fn();
}

describe('SSH connection lifecycle', () => {
  let clients: FakeClient[];
  let transport: SSHClient;

  beforeEach(() => {
    clients = [];
    (Client as unknown as jest.Mock).mockImplementation(() => {
      const client = new FakeClient();
      clients.push(client);
      return client;
    });
    transport = new SSHClient(
      { host: 'host', auth: { method: 'password', username: 'user', password: 'secret' } },
      new Logger({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
      'Strip',
    );
  });

  test('shares an in-flight connection and ignores late events from an old session', async () => {
    const first = transport.connect();
    const same = transport.connect();
    expect(clients).toHaveLength(2);
    clients[1].emit('ready');
    await Promise.all([first, same]);
    clients[1].emit('close');
    const reconnect = transport.connect();
    clients[2].emit('ready');
    await reconnect;
    clients[1].emit('close');
    clients[1].emit('error', new Error('old connection'));
    expect(transport.getIsConnected()).toBe(true);
  });

  test('closes a session when opening a command channel fails', async () => {
    const connecting = transport.connect();
    clients[1].emit('ready');
    await connecting;
    clients[1].exec.mockImplementation((_command, callback) => callback(new Error('channel failed')));
    await expect(transport.exec('test')).rejects.toThrow('channel failed');
    expect(transport.getIsConnected()).toBe(false);
    expect(clients[1].end).toHaveBeenCalled();
  });
});
