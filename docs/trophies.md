# Trophy collection (research)

PKG Shelf can read the trophy data of every game on a console and keep it.
The collection page is `/trophies`, each game's page gets a Trophies section,
and each console card gets a **Sync trophies** button. Syncs also run on
their own (see [Automatic sync](#automatic-sync)).

Status: works for PS5 games. PS4 games are matched to their trophy sets, but
their trophy lists and progress can't be read yet (see [PS4](#ps4)).

## How a sync works

The console's trophy files are not encrypted, so PKG Shelf reads them over the
console's FTP server: [ftpsrv](https://github.com/ps5-payload-dev/ftpsrv),
default port 2121, which can be set per console. Nothing on the console is
written or changed.

1. **Users:** `/user/home/<8 hex digits>/username.dat`.
2. **Games → trophy sets:** for each folder in `/system_data/priv/appmeta/<TITLE ID>/`,
   the set ID (`NPWR12345_00`) inside `trophy2/npbind.dat` (PS5) or
   `npbind.dat` (PS4). Titles already mapped are not read again.
3. **Trophy lists:** `/user/trophy2/nobackup/conf/<NPWR>/TROPHY.UCP`, one per
   set. It is read again only when its size or date changes. Only the needed
   parts are fetched (FTP `REST` + a partial `RETR`): the table, `tropconf.json`,
   one language's `tropmeta_<lang>.json` (en-US, then en-GB, then the set's
   default), one game picture and each trophy's picture.
4. **Progress:** `/user/home/<user>/trophy2/nobackup/data/<NPWR>/TRPTITLE.DAT`,
   one per user and set. It is read again only when its size or date changes.

A full first sync of the test console took 11 s (22 sets, 1026 trophies with
pictures). Later syncs take under a second when nothing changed.

### Automatic sync

Settings → Trophies → *Sync trophies automatically*: every 5, 15 (default),
30 or 60 minutes, or *Only when I press Sync*. When it is on, the server syncs
every console that PKG Manager reports online:

- every interval, counted from the start of the last sync;
- right after a console comes online;
- two minutes after a failed sync, for example when ftpsrv wasn't loaded yet;
- when someone opens the Trophies page, a game's trophy page or a title page,
  if the last sync started more than two minutes ago (`POST
  /api/consoles/:id/trophies/sync` with `{ "auto": true }`; the server
  decides).

Offline consoles are never contacted. Due consoles are checked every 30
seconds, which costs nothing until one is due. The **Sync trophies** button
always syncs.

Most automatic syncs find nothing new. Those don't rewrite `trophies.json`
(the data folder may be on flash storage) and don't make clients fetch it
again. Only the sync time moves: clients get it from the `trophy-sync` event,
and it is written with the next real change, or on shutdown. A file that
can't be read (failed checksum, unexpected layout, bad JSON) skips only
itself. It is listed in the sync status and read again on the next sync. A
lost connection fails the whole sync.

### What is stored

- `data/trophies.json`: `sets` (per set: name, platforms, language, trophies
  with grade, hidden flag, name, detail and picture) and `consoles` (per
  console: users, title → set map, per user and set the earned trophy IDs with
  unlock times, the last sync time, error and skipped files).
- `data/trophy-icons/<name>.png`: pictures, stored once each. The name is a
  hash of the console's file and the saved size. Served at
  `/api/trophy-icons/<name>` with immutable caching.

The console keeps pictures at 512×512 (268 KiB on average). The UI shows
them at 56–96 px, so PKG Shelf saves smaller copies:

- game pictures at 256×256;
- trophy pictures at 128×128.

Each target pixel is the average of the source pixels it covers, weighted
by alpha so transparent pixels add no colour. Colour chunks (`iCCP`, `sRGB`,
`gAMA`, `cHRM`) are kept. Copies are RGB when every pixel is opaque.

The shrinking needs no dependencies (`server/trophies/png.js`). It runs on up
to three worker threads while the next pictures download. On the test console
that is 23 MiB instead of 259 MiB for 991 pictures. The first sync took 11 s
instead of 10 s, and the server's event loop never stalled more than 14 ms.
Chromium decodes all 991 originals and all 991 copies to the same pixels as
`png.js`.

A picture that can't be decoded (interlaced, an unusual layout or damaged)
is kept as it came. So is one whose copy would not be smaller.

## File formats

All numbers are big-endian. Worked out on firmware 12.20 and checked against
[KIK-Trophy](https://github.com/kiikeep/KIK-Trophy) (`app/core.cjs`), which
reads and rewrites the same files, and the
[PS5_Trophy_Hexpat](https://github.com/B-a-t-a-n-g/PS5_Trophy_Hexpat) ImHex
pattern.

### TROPHY.UCP (set definition)

A plain archive. Magic `b2 28 c6 0a`, file count at `0x10`, row size `0x40` at
`0x14`, table at `0x60`. Each row is `name[0x20]`, `offset u64`, `size u64`.

| File | Contents |
| --- | --- |
| `tropconf.json` | `trophyNpCommId`, `trophyDefinitionRevision`, `platform` (`["PS5","PSPC"]`), `defaultLanguage`, `trophies[]` with `id` ("0000"), `grade` (P/G/S/B), `hidden`, groups |
| `tropmeta_<lang>.json` | `metadata.titleMetadata.name` and `metadata.trophyMetadata[]` with `id`, `name`, `detail`. About 20 languages per set |
| `icon0_<lang>.png` | game picture, 512×512, one per language (usually the same picture) |
| `tropNNNN.png` | trophy picture, 512×512 |

### TRPTITLE.DAT (one user's progress in one set)

- **Container:** header `0x40`: magic `T2PD`, version `0x00010000`, block size
  `u64 0x420` at `0x08`, block count `u64` at `0x20`. Each block is `0x400`
  bytes of data followed by their SHA-256. The data of all blocks, joined, is
  the logical file.
- **Logical file:** magic `T2TD`, version `0x00010000`, section count at
  `0x08` (9 today), table of sections at `0x30`. Each table row is `0x20` bytes:
  `type`, `record body size`, `?`, `record count`, `offset u64`. Each record is
  a `0x10` header (`type`, `body size`) and then the body.

| Type | Records | Contents |
| --- | --- | --- |
| `0x001` | 1 | version |
| `0x002` | 1 | three times; PSN account ID at body `+0x20` (file offset `0x200`); user ID at `+0x28` |
| `0x100` | 1 | 20-byte hash |
| `0x300` | 1 | set ID (`NPWR39144_00`) and hashes |
| `0x400` | 1 | bitmasks, one bit per trophy (byte 0 bit 0 = trophy 0). At `+0x10`: the trophies of the base game (Ghost of Tsushima: 52 of 77 bits; Iki Island adds 25) |
| `0x500` | 1 per trophy | trophy ID, grade, and for the platinum the mask of trophies it needs |
| `0x600` | 1 | times and a counter |
| `0x700` | 1 | zeros on every file seen |
| `0x800` | 1 per trophy | **progress**: `+0x00` trophy ID, `+0x04` flags (bit 0 = earned), `+0x10` unlock time, UTC, microseconds since 0001-01-01 |

PKG Shelf reads only `0x300` (the set ID) and `0x800` (earned flags and times).
It also checks every block's SHA-256, which catches a file the console rewrote
while it was being read.

Times convert to Unix ms with `(t - 62135596800000000) / 1000`.

### Others

- `npbind.dat`: the set ID appears as plain text. PKG Shelf takes the first
  `NPWR\d{5}_\d{2}` in the file's first 4 KiB.
- `username.dat`: the name, padded with zeros.
- `/user/home/<user>/np_uds/nobackup/stats/<NPWR>/stats.dat`: the same
  container (magic `USPD`). Probably the progress of trophies with progress
  bars. Not read yet.

## ftpsrv behaviour

ftpsrv v0.22 offers `MLSD` (exact sizes and `modify=` times), `SIZE`, `REST` at
any offset and passive mode. It does not offer `MDTM`. Two quirks:

- `MLSD <path>` ignores its path and lists the current folder. PKG Shelf sends
  `CWD <path>` and then a bare `MLSD`.
- Closing a data connection early to stop a partial read gets `550 Broken
  pipe`. That reply is expected and is not an error.

## PS4

PS4 games are matched to their sets (6 on the test console), but:

- there is no `/user/trophy/...` folder with PS4 set definitions;
- each user's PS4 trophy data is one encrypted 8 MiB image,
  `/user/home/<user>/trophy/data/sce_trop/trophy.img`, with a 96-byte
  `sealedkey` beside it. There is no `trophy_local.db` like on a PS4.

Reading PS4 trophies would need code running on the console, either to unseal
the key and mount the image, or to ask the system's trophy service. A payload
could serve the result to PKG Shelf the same way PKG Manager serves installs.
Until then the UI says PS4 trophy data can't be read yet.

## What the test console showed

PS5 Pro, firmware 12.20, 49 installed titles, of which 29 have a trophy set;
22 PS5 sets with lists. User GodGamer has progress files for 19 sets, first
played between 2026-11-22 and 2026-11-29. User Aline has none.

All 19 files have no trophy earned: every flag and unlock time is zero. They
also have PSN account ID `0` at `0x200`, so this user is likely a local
account with no PSN sign-in or fake activation. That may be why nothing
unlocks.

**Not yet verified:** a file with a real unlock. The earned flag and time
layout comes from KIK-Trophy, not from this console.

## Next steps

- Verify with a user that has earned trophies.
- Read `stats.dat` for progress-bar trophies.
- PS4 via a console payload.
