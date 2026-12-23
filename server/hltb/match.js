// From a package's title to a HowLongToBeat game: what to search for, and
// which search result is the same game.
//
// Package titles carry marks and edition names HowLongToBeat leaves out
// ("ELDEN RING™", "Hollow Knight: Voidheart Edition"), and HowLongToBeat tells
// same-named games apart by year ("God of War (2018)"). So names are compared
// in a loose form (lower case, no marks or accents, roman numerals as digits),
// an edition suffix may be dropped, and when several games are equally close
// the one released on the package's console wins.

const ROMAN = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10, xi: 11, xii: 12, xiii: 13, xiv: 14, xv: 15, xvi: 16, xvii: 17, xviii: 18, xix: 19, xx: 20 };
// Trailing words that name an edition of a game rather than the game.
const EDITIONS = [
  // "... Nintendo Switch Edition" and "... for Nintendo Switch", with no mark before it.
  /\s*(?:[-–—:]\s*|\s+)(?:for\s+)?nintendo switch(?:\s*2)?(?:\s+edition)?\s*$/iu,
  // A last part, after ":" or " - ", that names one: "...: Voidheart Edition", "... - Master Collection Version".
  /\s*(?:[:–—]|\s-)\s*(?:(?![:–—]|\s-\s).)*\b(?:edition|cut|version)\s*$/iu,
  // One word and the edition word: "... Enhanced Edition", "... DIRECTOR'S CUT".
  /\s+(?:game of the year|[\p{L}\p{N}'+&]+)\s+(?:edition|cut|version)\s*$/iu,
  // Single words and consoles: "... Remastered", "... - PS5".
  /(?:\s*[-–—:]\s*|\s+)(?:remaster(?:ed)?|enhanced|hd|(?:for\s+)?(?:ps[45]|playstation\s*[45])(?:\s*(?:&|and|\/)\s*(?:ps[45]|playstation\s*[45]))?)\s*$/iu,
];
const YEAR = /\s*\((?:19|20)\d\d\)\s*$/;
const SUBTITLE = /\s*[:–—]\s+|\s+-\s+/;
// HowLongToBeat also lists DLC, mods and ROM hacks; compilations, multiplayer
// and endless games are games.
const NOT_GAMES = new Set(['dlc', 'mod', 'hack']);
export const isGame = (game) => !NOT_GAMES.has(String(game?.type || '').toLowerCase());
const ACCEPT = 0.8; // least similarity for a result that is not the same name

// The title as people write it: no ™/®/©, straight quotes, Greek letters spelled out.
export function cleanName(name) {
  return String(name || '')
    .replace(/[™®©]/g, ' ')
    .replace(/[’‘`´]/g, "'")
    .replace(/[“”]/g, '"')
    .normalize('NFKC') // Ⅲ -> III, full-width letters -> ASCII
    .replace(/[Σσ]/g, ' Sigma ')
    .replace(/[Δδ]/g, ' Delta ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([:!?.,])/g, '$1')
    .trim();
}

// Without the edition suffix(es): "Mortal Shell: Enhanced Edition" -> "Mortal Shell".
export function baseName(name) {
  let result = cleanName(name);
  for (let i = 0; i < 3; i++) {
    const edition = EDITIONS.find((pattern) => pattern.test(result));
    const shorter = edition ? result.replace(edition, '').replace(/[\s:–—-]+$/, '').trim() : '';
    if (!shorter || shorter === result) break;
    result = shorter;
  }
  return result;
}

// The comparable form: "Marvel's Spider-Man: Miles Morales" -> "marvels spider man miles morales".
export function nameKey(name) {
  return cleanName(name)
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['"]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .map((word) => (ROMAN[word] ? String(ROMAN[word]) : word))
    .join(' ');
}

// What to type into HowLongToBeat's search: words only, since every word has
// to appear in the game's name ("NieR:Automata" would not find "NieR: Automata").
export function searchText(name) {
  return cleanName(name)
    .replace(/[:;,.!?()[\]{}+/\\|"–—_~*#]+/g, ' ')
    .replace(/(^|\s)-+|-+(\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// The searches worth making for a title, best first.
export function searchesFor(name) {
  const searches = [];
  for (const text of [searchText(name), searchText(baseName(name))]) {
    if (text && !searches.some((entry) => entry.toLowerCase() === text.toLowerCase())) searches.push(text);
  }
  return searches;
}

function bigrams(text) {
  const padded = ` ${text} `;
  const result = new Map();
  for (let i = 0; i < padded.length - 1; i++) {
    const gram = padded.slice(i, i + 2);
    result.set(gram, (result.get(gram) || 0) + 1);
  }
  return result;
}

// Sørensen–Dice over letter pairs: 1 for the same text, 0 for nothing in common.
export function similarity(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const left = bigrams(a);
  const right = bigrams(b);
  let shared = 0;
  let total = 0;
  for (const [gram, n] of left) {
    shared += Math.min(n, right.get(gram) || 0);
    total += n;
  }
  for (const n of right.values()) total += n;
  return (2 * shared) / total;
}

const numbers = (key) => key.split(' ').filter((word) => /^\d+$/.test(word)).join(' ');

// How close a result's names are to the title: 1 = same name, down to 0.
function score(title, game) {
  const wanted = [nameKey(title), nameKey(baseName(title))];
  const names = [game.name, ...String(game.alias || '').split(/\s*[,;]\s+/)].filter(Boolean);
  let best = 0;
  for (const name of names) {
    const plain = name.replace(YEAR, '');
    const keys = [nameKey(plain), nameKey(baseName(plain))];
    // The title may leave out the subtitle: "METAL GEAR SOLID V" is "Metal Gear Solid V: The Phantom Pain".
    const head = plain.split(SUBTITLE)[0];
    if (head !== plain && wanted.includes(nameKey(head))) best = Math.max(best, 0.86);
    for (const [i, want] of wanted.entries()) {
      for (const [j, key] of keys.entries()) {
        if (!want || !key) continue;
        // Exact names first; the same game without its edition words just after.
        if (want === key) {
          best = Math.max(best, i + j === 0 ? 1 : 0.97);
          continue;
        }
        // Sequels and numbered games must agree on their numbers ("Nioh" is not "Nioh 2").
        if (numbers(want) !== numbers(key)) continue;
        best = Math.max(best, similarity(want, key) * 0.95);
      }
    }
  }
  return best;
}

const PLATFORM = { PS5: /playstation 5/i, PS4: /playstation 4/i, Switch: /nintendo switch(?! 2)/i };

// The search result that is this title, or null. `platform` ('PS4'/'PS5'/'Switch')
// breaks ties between games of the same name.
export function pickGame(title, games, { platform = null } = {}) {
  const onConsole = PLATFORM[platform];
  let best = null;
  for (const [index, game] of games.entries()) {
    if (!isGame(game)) continue;
    const value = score(title, game);
    if (value < ACCEPT) continue;
    const candidate = {
      game,
      score: value,
      console: onConsole ? onConsole.test(game.platforms) : false,
      timed: Boolean(game.main || game.plus || game.full),
      index,
    };
    if (!best || better(candidate, best)) best = candidate;
  }
  return best ? { game: best.game, score: Math.round(best.score * 1000) / 1000 } : null;
}

// Closer name first; then released on the package's console; then newer
// (remakes share their names with the originals and are what consoles run
// today); then HowLongToBeat's own order (most popular first).
function better(a, b) {
  if (Math.abs(a.score - b.score) > 0.02) return a.score > b.score;
  if (a.console !== b.console) return a.console;
  if (a.timed !== b.timed) return a.timed;
  if ((a.game.year || 0) !== (b.game.year || 0)) return (a.game.year || 0) > (b.game.year || 0);
  return a.index < b.index;
}
