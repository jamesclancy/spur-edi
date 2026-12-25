import { type AddressInfo, createServer, type Server, type Socket } from 'node:net';
import { createSecureContext, type SecureContext, TLSSocket } from 'node:tls';

// A scripted in-process FTP server for unit tests, written from RFC 959, RFC 2228 and RFC 4217
// (AUTH TLS, PBSZ, PROT): plain, explicit or implicit TLS, a login and an empty passive LIST,
// with the data connection under TLS after PROT P. WP-414 uses it to show the client reaching
// a second address and checking the certificate against the configured name.

export interface FtpTlsStubOptions {
  tls: 'none' | 'explicit' | 'implicit';
  /** Certificate and key for the control and data connections; needed unless `tls: none`. */
  cert?: string;
  key?: string;
  password?: string;
}

export interface FtpTlsStub {
  port: number;
  /** Control connections accepted. */
  connections(): number;
  /** Commands received; PASS arguments are removed. */
  commands: string[];
  close(): Promise<void>;
}

/** Bytes to TLS from the first one, as an accepted socket of a TLS server. */
const secured = (socket: Socket, context: SecureContext): TLSSocket =>
  new TLSSocket(socket, { isServer: true, secureContext: context });

export async function startFtpTlsStub(options: FtpTlsStubOptions): Promise<FtpTlsStub> {
  const context =
    options.tls === 'none'
      ? undefined
      : createSecureContext({ cert: options.cert, key: options.key });
  const sockets = new Set<Socket>();
  const commands: string[] = [];
  let connections = 0;
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  };

  // One data listener; each connection is ended once its LIST has been asked for.
  let protect = false;
  let ready: Socket | undefined;
  let listed: (() => void) | undefined;
  const dataServer = createServer((raw) => {
    track(raw);
    const socket = protect && context !== undefined ? secured(raw, context) : raw;
    socket.on('error', () => {});
    const go = () => {
      if (listed !== undefined) {
        const done = listed;
        listed = undefined;
        socket.end(done);
      } else ready = socket;
    };
    if (socket instanceof TLSSocket) socket.once('secure', go);
    else go();
  });
  await new Promise<void>((done) => dataServer.listen(0, '127.0.0.1', done));
  const dataPort = (dataServer.address() as AddressInfo).port;

  const session = (raw: Socket) => {
    connections++;
    track(raw);
    let socket: Socket = options.tls === 'implicit' && context ? secured(raw, context) : raw;
    let buffer = '';
    let authed = false;
    const send = (line: string) => socket.write(`${line}\r\n`);
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('latin1');
      for (let end = buffer.indexOf('\r\n'); end !== -1; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const [verb = '', ...args] = line.split(' ');
        const command = verb.toUpperCase();
        commands.push(command === 'PASS' ? 'PASS' : line);
        if (command === 'AUTH' && options.tls === 'explicit' && context !== undefined) {
          send('234 AUTH TLS ok');
          socket.removeListener('data', onData);
          socket = secured(socket, context);
          socket.on('error', () => {});
          socket.on('data', onData);
        } else if (command === 'USER') send('331 password please');
        else if (command === 'PASS') {
          authed = args.join(' ') === (options.password ?? 'pw');
          send(authed ? '230 logged in' : '530 login incorrect');
        } else if (command === 'FEAT') send('211 End');
        else if (command === 'EPSV') send('502 not implemented');
        else if (command === 'PROT') {
          protect = args[0]?.toUpperCase() === 'P';
          send('200 ok');
        } else if (!authed && command !== 'OPTS' && command !== 'PBSZ') {
          send('530 not logged in');
        } else if (command === 'PASV') {
          send(`227 Entering Passive Mode (127,0,0,1,${dataPort >> 8},${dataPort & 255})`);
        } else if (command === 'LIST') {
          send('150 listing');
          const done = () => setTimeout(() => send('226 done'), 20);
          if (ready !== undefined) {
            const data = ready;
            ready = undefined;
            data.end(done);
          } else listed = done;
        } else send('200 ok');
      }
    };
    socket.on('data', onData);
    send('220 ready');
  };
  const server: Server = createServer(session);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    commands,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((done) => dataServer.close(done));
      await new Promise((done) => server.close(done));
    },
  };
}
