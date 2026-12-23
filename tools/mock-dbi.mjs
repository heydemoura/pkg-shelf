// A Switch running DBI's "Run FTP server", install port only: anonymous login,
// passive mode, STOR. It mimics how DBI ends: after QUIT, or when a session
// that installed something disconnects, it stops listening until open() again
// ("Run FTP server" chosen once more on the console).
import crypto from 'node:crypto';
import net from 'node:net';

export async function startMockDbi({ host = '127.0.0.1', port = 0, speed = 0, finishMs = 0, sticky = false } = {}) {
  const state = {
    installs: [], sessions: 0, commands: [], listening: false, speed, finishMs, sticky,
    reject: '', // answers the next STOR with this 5xx text
    breakAfter: 0, // drops the next upload after so many bytes
  };
  const sockets = new Set();
  let server = null;
  let bound = port;

  const close = () => new Promise((resolve) => {
    state.listening = false;
    for (const socket of sockets) socket.destroy();
    if (!server) return resolve();
    const old = server;
    server = null;
    old.close(() => resolve());
  });

  function session(control) {
    sockets.add(control);
    let passive = null;
    let waiting = null; // the data connection, or whoever waits for it
    let installed = false;
    let buffer = '';
    let busy = Promise.resolve();
    const say = (text) => { if (!control.destroyed) control.write(`${text}\r\n`); };
    say('220 DBI FTP server ready');
    control.on('error', () => {});
    control.on('close', () => {
      sockets.delete(control);
      passive?.close();
      if (installed && !state.sticky) void close();
    });

    const receive = async (name) => {
      if (state.reject) {
        const text = state.reject;
        state.reject = '';
        return say(`550 ${text}`);
      }
      say('150 Ready to receive');
      const data = await waiting;
      sockets.add(data);
      const hash = crypto.createHash('sha256');
      const entry = { name, bytes: 0, sha256: '', done: false };
      state.installs.push(entry);
      const started = Date.now();
      const whole = await new Promise((resolve) => {
        data.on('error', () => resolve(false));
        data.on('close', () => resolve(false));
        data.on('end', () => resolve(true));
        data.on('data', (chunk) => {
          entry.bytes += chunk.length;
          hash.update(chunk);
          if (state.breakAfter && entry.bytes >= state.breakAfter) {
            state.breakAfter = 0;
            data.destroy();
            return;
          }
          if (!state.speed) return;
          const early = (entry.bytes / state.speed) * 1000 - (Date.now() - started);
          if (early > 5) {
            data.pause();
            setTimeout(() => data.resume(), Math.min(early, 500));
          }
        });
      });
      data.destroy();
      sockets.delete(data);
      if (!whole) return say('426 Installation aborted: not enough space');
      if (state.finishMs) await new Promise((resolve) => setTimeout(resolve, state.finishMs));
      Object.assign(entry, { sha256: hash.digest('hex'), done: true });
      installed = true;
      return say('226 Transfer complete');
    };

    const handle = async (line) => {
      const [, verb, argument] = /^(\S+)\s*(.*)$/.exec(line) || [];
      state.commands.push(line);
      switch ((verb || '').toUpperCase()) {
        case 'USER': return say('331 Any password');
        case 'PASS': return say('230 Logged in');
        case 'TYPE': case 'NOOP': return say('200 OK');
        case 'PASV': {
          passive?.close();
          passive = net.createServer();
          waiting = new Promise((resolve) => passive.once('connection', resolve));
          await new Promise((resolve) => passive.listen(0, host, resolve));
          const at = passive.address().port;
          return say(`227 Entering Passive Mode (${host.replaceAll('.', ',')},${at >> 8},${at & 255})`);
        }
        case 'STOR': return receive(argument);
        case 'QUIT':
          say('221 Bye');
          control.end();
          return state.sticky ? undefined : close();
        default: return say('502 Not implemented');
      }
    };
    control.on('data', (chunk) => {
      buffer += chunk;
      for (let index = buffer.indexOf('\r\n'); index >= 0; index = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (/^USER/i.test(line)) state.sessions++;
        busy = busy.then(() => handle(line)).catch(() => {});
      }
    });
  }

  const open = async () => {
    if (server) return;
    server = net.createServer(session);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(bound, host, resolve);
    });
    bound = server.address().port;
    state.listening = true;
  };
  await open();
  return { host, get port() { return bound; }, state, open, close };
}
