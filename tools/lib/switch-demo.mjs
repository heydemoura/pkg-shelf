// The Nintendo Switch shelf of the demo library: fictional games, as NSP, NSZ and XCI.
import fs from 'node:fs';
import path from 'node:path';
import { renderCover } from './cover-art.mjs';
import { FIXTURE_KEYS, buildSwitchPackage } from './switch-package.mjs';

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

export const SWITCH_CATALOGUE = [
  { id: '01007A0011110000', title: 'Comet Courier', publisher: 'Tiny Orbit Works', art: 'planet', localized: { 'ja-JP': 'コメット・クーリエ', 'pt-BR': 'Correio do Cometa' }, packages: [
    { kind: 'base', extension: 'nsp', size: 6.1 * GiB, shown: '1.0.0', system: '16.0.3' },
    { kind: 'update', extension: 'nsz', size: 410 * MiB, version: 196608, shown: '1.3.0', system: '18.1.0' },
    { kind: 'dlc', extension: 'nsp', size: 640 * MiB, name: 'Far Side Routes' },
    { kind: 'dlc', extension: 'nsp', size: 90 * MiB, name: 'Retro Rocket Set' },
  ] },
  { id: '01007A0022220000', title: 'Tidepool Tactics', publisher: 'Saltglass Studio', art: 'tides', packages: [
    { kind: 'base', extension: 'xci', size: 3.6 * GiB, shown: '1.0.1', system: '14.1.2' },
    { kind: 'update', extension: 'nsp', size: 220 * MiB, version: 65536, shown: '1.1.0', system: '15.0.1' },
  ] },
  { id: '01007A0033330000', title: 'Origami Rally', publisher: 'Foldline', art: 'paper', packages: [
    { kind: 'base', extension: 'nsz', size: 1.2 * GiB, shown: '1.0.4', system: '13.2.1' },
  ] },
  { id: '01007A0044440000', title: 'Pond Season', publisher: 'Quiet Water Games', art: 'koi', packages: [
    { kind: 'base', extension: 'nsp', size: 780 * MiB, shown: '2.0.0', system: '12.1.0' },
  ] },
];

// Writes Switch/<Game>/... below `dir`, and the matching made-up prod.keys to `keysFile`.
export async function writeSwitchDemo(dir, keysFile) {
  await fs.promises.mkdir(path.dirname(keysFile), { recursive: true });
  await fs.promises.writeFile(keysFile, FIXTURE_KEYS);
  const written = [];
  for (const game of SWITCH_CATALOGUE) {
    const icon = renderCover({ title: game.title, art: game.art });
    let addOn = 0;
    for (const pkg of game.packages) {
      const id = pkg.kind === 'base' ? game.id : `${game.id.slice(0, 12)}${pkg.kind === 'update' ? '0800' : `1${String(++addOn).padStart(3, '0')}`}`;
      const { version = 0 } = pkg;
      const name = `${game.title}${pkg.kind === 'dlc' ? ` [DLC ${pkg.name}]` : ''} [${id}][v${version}].${pkg.extension}`;
      const { file, size } = await buildSwitchPackage(path.join(dir, 'Switch', game.title, name), {
        kind: pkg.kind, applicationId: game.id, id, version, titles: { 'en-US': game.title, ...game.localized }, publisher: game.publisher,
        displayVersion: pkg.shown, requiredSystem: pkg.system, icon, size: Math.round(pkg.size / 512) * 512,
      });
      written.push({ file, size, kind: pkg.kind, titleId: game.id });
    }
  }
  return written;
}
