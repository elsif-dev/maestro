import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

export type UpstreamHandler = (req: IncomingMessage, res: ServerResponse) => void;

/** A configurable node:http fixture on port 0. Upgrades get a raw 101 handshake and echo bytes both ways unless `upgrade` is given. */
export function createUpstream(handler: UpstreamHandler, o?: { upgrade?: (req: IncomingMessage, socket: Socket, head: Buffer) => void }): Server {
  const server = createServer(handler);
  server.on('upgrade', (req, socket: Socket, head: Buffer) => {
    if (o?.upgrade) { o.upgrade(req, socket, head); return; }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    if (head.length > 0) socket.unshift(head);
    socket.on('data', (chunk: Buffer) => socket.write(chunk));
    // The socket is allowHalfOpen: a FIN from the far end only ends the
    // readable half, so 'close' never fires without this.
    socket.on('end', () => socket.destroy());
  });
  return server;
}

export function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

export function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}
