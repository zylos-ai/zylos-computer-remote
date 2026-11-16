import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';

// GHSA-58qx-3vcg-4xpx: non-byte TypedArrays used as close reasons must be
// copied by byteLength or rejected, without sending uninitialized close bytes.
// Never include the received buffer in assertion diagnostics or test output.
test('ws safely handles a Float32Array close reason and sends initialized bytes', { timeout: 5000 }, async (t) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, skipUTF8Validation: true });
  let client;
  t.after(async () => {
    client?.terminate();
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  await once(server, 'listening');
  server.once('connection', (socket) => {
    const reason = new Float32Array(20);
    try {
      socket.close(1000, reason);
    } catch (error) {
      // Recent ws versions only accept strings/Uint8Arrays. A rejected wider
      // TypedArray must not send a frame; follow it with its explicit byte view.
      assert.equal(error instanceof TypeError, true);
      assert.equal(error.message, 'Second argument must be a string or a Uint8Array');
      socket.close(1000, new Uint8Array(reason.buffer, reason.byteOffset, reason.byteLength));
    }
  });
  client = new WebSocket(`ws://127.0.0.1:${server.address().port}`, { skipUTF8Validation: true });
  // Cleanup can terminate a connecting client when an earlier assertion fails.
  client.on('error', () => {});
  const [code, reason] = await once(client, 'close');
  assert.equal(code, 1000);
  assert.equal(reason.length, 80);
  assert.equal(reason.every((byte) => byte === 0), true, 'close reason must contain exactly the initialized zero bytes');
});
