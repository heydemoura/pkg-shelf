// The FTP server of a jailbroken PS4 (GoldHEN, port 2121), as far as PKG Shelf
// uses it. Replies follow ftps4 (Scene-Collective/ps4-ftp), the open server of
// that family: CWD and SIZE answer 550 for what isn't there, MKD, DELE and RNTO
// answer 226, and a full drive goes unnoticed (226 with a short file).
// `model` 'ps5' or 'other' makes it one of the servers PKG Shelf must refuse.
import crypto from 'node:crypto';
import net from 'node:net';

const LIBRARY = '/system/common/lib/libkernel.sprx';
const MAGIC = { ps4: '4f153d1d', ps5: '5414f5ee', other: '' };

export async function startMockPs4({ host = '127.0.0.1', port = 0, model = 'ps4', greeting = '220 FTPS4 Server ready.', speed = 0, installed = {}, directories = [], ...options } = {}) {
  const state = {
    model, speed, commands: [], sessions: 0, open: 0,
    decrypt: false, // GoldHEN's switch, for every connection
    selfCommand: false, selfOn: true, // ftpsrv's own, which starts enabled
    size32: true, // SIZE keeps the low 32 bits, like GoldHEN
    capacity: Infinity, // bytes an upload can write before the drive is full
    breakAfter: 0, // drops the next upload after so many bytes
    reject: '', // answers the next STOR with this 5xx text
    files: new Map(Object.entries(installed).map(([file, size]) => [file, { size, sha256: '' }])),
    directories: new Set(['/', '/data', '/user', ...directories]),
    ...options,
  };
  const sockets = new Set();

  const library = () => {
    const decrypted = state.decrypt || (state.selfCommand && state.selfOn);
    return Buffer.concat([Buffer.from(decrypted ? '7f454c46' : MAGIC[state.model], 'hex'), Buffer.alloc(300_000, 7)]);
  };

  const server = net.createServer((control) => {
    sockets.add(control);
    state.sessions++;
    state.open++;
    let passive = null;
    let waiting = null;
    let renaming = '';
    let buffer = '';
    let busy = Promise.resolve();
    const say = (text) => { if (!control.destroyed) control.write(`${text}\r\n`); };
    say(greeting);
    control.on('error', () => {});
    control.on('close', () => {
      state.open--;
      sockets.delete(control);
      passive?.close();
    });

    const receive = async (file) => {
      if (state.reject) {
        say(`550 ${state.reject}`);
        state.reject = '';
        return;
      }
      if (!state.directories.has(file.slice(0, file.lastIndexOf('/')) || '/')) return say('550 File not found.');
      say('150 Opening Image mode data transfer.');
      const data = await waiting;
      sockets.add(data);
      const hash = crypto.createHash('sha256');
      const entry = { size: 0, sha256: '' };
      state.files.set(file, entry);
      const started = Date.now();
      let received = 0;
      await new Promise((resolve) => {
        data.on('error', resolve);
        data.on('close', resolve);
        data.on('end', resolve);
        data.on('data', (chunk) => {
          received += chunk.length;
          hash.update(chunk);
          entry.size = Math.min(received, state.capacity);
          if (state.breakAfter && received >= state.breakAfter) {
            state.breakAfter = 0;
            control.destroy();
            data.destroy();
            return;
          }
          if (!state.speed) return;
          const early = (received / state.speed) * 1000 - (Date.now() - started);
          if (early > 5) {
            data.pause();
            setTimeout(() => data.resume(), Math.min(early, 500));
          }
        });
      });
      data.destroy();
      sockets.delete(data);
      entry.sha256 = hash.digest('hex');
      return say('226 Transfer completed.');
    };

    const handle = async (line) => {
      const [, verb, argument] = /^(\S+)\s*(.*)$/.exec(line) || [];
      state.commands.push(line);
      switch ((verb || '').toUpperCase()) {
        case 'USER': return say('331 Username OK, need password b0ss.');
        case 'PASS': return say('230 User logged in!');
        case 'TYPE': return say('200 Okay');
        case 'CWD': return say(state.directories.has(argument) ? '250 Requested file action okay, completed.' : '550 Invalid directory.');
        case 'MKD':
          state.directories.add(argument);
          return say('226 Directory created.');
        case 'SIZE': {
          const entry = state.files.get(argument);
          return say(entry ? `213 ${state.size32 ? entry.size % 2 ** 32 : entry.size}` : '550 The file doesn\'t exist.');
        }
        case 'DELE': return say(state.files.delete(argument) ? '226 File deleted.' : '550 Could not delete the file.');
        case 'RNFR':
          if (!state.files.has(argument)) return say('550 The file doesn\'t exist.');
          renaming = argument;
          return say('350 I need the destination name b0ss.');
        case 'RNTO':
          state.files.set(argument, state.files.get(renaming));
          state.files.delete(renaming);
          return say('226 Rename completed.');
        case 'DECRYPT':
          state.decrypt = !state.decrypt;
          return say(`200 SELF decryption ${state.decrypt ? 'enabled' : 'disabled'}`);
        case 'SELF':
          if (!state.selfCommand) break;
          state.selfOn = !state.selfOn;
          return say(`200 SELF transfer mode ${state.selfOn ? 'enabled' : 'disabled'}`);
        case 'PASV': {
          passive?.close();
          passive = net.createServer();
          waiting = new Promise((resolve) => passive.once('connection', resolve));
          await new Promise((resolve) => passive.listen(0, host, resolve));
          const at = passive.address().port;
          return say(`227 Entering Passive Mode (${host.replaceAll('.', ',')},${at >> 8},${at & 255})`);
        }
        case 'RETR': {
          if (argument !== LIBRARY || state.model === 'other') {
            (await waiting).destroy();
            return say('550 File not found.');
          }
          say('150 Opening Image mode data transfer.');
          const data = await waiting;
          data.on('error', () => {});
          data.end(library());
          return say('226 Transfer completed.');
        }
        case 'STOR': return receive(argument);
        case 'QUIT':
          say('221 Goodbye senpai :\'(');
          return control.end();
        default:
      }
      return say('502 Sorry, command not implemented. :(');
    };
    control.on('data', (chunk) => {
      buffer += chunk;
      for (let index = buffer.indexOf('\r\n'); index >= 0; index = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        busy = busy.then(() => handle(line)).catch(() => {});
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return {
    host, port: server.address().port, state,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
