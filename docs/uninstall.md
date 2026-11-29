# Uninstalling games

A title page shows **Uninstall from <console>** once the target console
reports the game's base as installed. After a confirmation, PKG Shelf
removes the game, its update and its DLC from the console. Saved data stays,
and the game can be installed again from the same page.

## How it works

PKG Manager can install but not remove games, and nothing else on the
console offers removal over the network. So PKG Shelf brings its own small
payload, `server/uninstall/uninstall.c`, prebuilt as `uninstall.elf`.

1. **Checks:** the console must be online, have no installs queued or
   running (in PKG Shelf or in PKG Manager's own queue), and not be removing
   another game. The title must have a base package on the shelf, so that
   PKG Shelf can confirm the removal.
2. **Payload:** PKG Shelf copies the payload, writes the title ID right after
   the marker `PKGSHELF-UNINSTALL-TITLE:`, and sends it to the console's ELF
   loader (elfldr, port 9021, set per console). Writing the title in is
   needed because the loader passes no arguments over a plain socket. Then
   PKG Shelf closes its sending side.
3. **On the console:** the payload calls `sceUserServiceInitialize`,
   `sceAppInstUtilInitialize` and `sceAppInstUtilAppUnInstall(title)`. Only if
   that returns 0, it then calls `sceAppInstUtilAppUnInstallPat(title)` and
   `sceAppInstUtilAppUnInstallAddcont(title)`. Those are the clean-up calls
   PKG Manager uses for leftover updates and DLC. The loader connects the
   payload's output to the same socket, so PKG Shelf reads its result lines:

   ```
   PKGSHELF uninstall 1
   PKGSHELF title=PPSA01234
   PKGSHELF user=0x00000000
   PKGSHELF init=0x00000000
   PKGSHELF app=0x00000000
   PKGSHELF patch=0x00000000
   PKGSHELF addcont=0x80A30003
   PKGSHELF done
   ```

   The console mixes system log lines into that output (for example
   `[SceLncUtil] … getAppStatus`). Only `PKGSHELF` lines are read.
4. **Confirmation:** a 0 from `AppUnInstall` only means the request was
   accepted (see below). PKG Shelf then asks PKG Manager
   (`/api/upload/check`) every 2 seconds, for up to 5 minutes, until the base
   no longer shows as installed. Then it refreshes the installed badges of
   all the title's packages.

Installs queued for that console while it uninstalls wait in the queue
until it is done.

API: `POST /api/consoles/:id/uninstall` with `{ "titleId": "PPSA01234" }`
starts one. `GET /api/uninstalls` lists the latest 20 (`running`,
`completed` or `failed`, with phase, error and the payload's codes). The
`uninstalls` event sends the same list.

## Findings (PS5 Pro, firmware 12.20)

- **Real run, flOw (CUSA00180, a PS4 game, 193 MiB):** the uninstall finished
  in 0.6 s (`app=0`, `patch=0`, `addcont=0x80A30003`). Afterwards PKG Manager
  reported it not installed and `/user/app/CUSA00180` was gone (checked over
  FTP). PKG Shelf then reinstalled it in 8.6 s, and both checks showed it
  back at v1.00.
- **`sceAppInstUtilAppUnInstall` returns 0 for a title that isn't
  installed.** `PPSA00000` gave `app=0`, `patch=0`, `addcont=0x80A30003`. A 0
  only means "accepted", which is why PKG Shelf confirms through PKG Manager.
- **A first build hung before `main()`.** It linked `libSceAppInstUtil`
  before everything else, and the sender kept its side of the connection
  open. Each attempt left a `payload.elf` that ignored SIGKILL (3 MB; a
  reboot clears it). Linking in PKG Manager's order
  (`-lpthread -lSceNetCtl -lSceUserService -lSceSystemService -lSceAppInstUtil -lSceNet`)
  and closing the sending side, as PKG Manager does for its install helper,
  fixed it: the payload runs and exits in about 300 ms.
- The loader reads the ELF's length from its section headers. Output comes
  back over the same connection, which closes when the payload exits.

## Building the payload

```
PS5_PAYLOAD_SDK=/path/to/ps5-payload-sdk server/uninstall/build.sh
```

`uninstall.elf` is committed, so running PKG Shelf needs no SDK. The tests
check that the marker appears exactly once and that only the title bytes
change.

## Testing without a console

`tools/mock-console.mjs` has a stand-in ELF loader (`loaderPort` option). It
reads the payload, answers with the same lines and removes the title after
`uninstallMs`. `setUninstall({ code })` makes it refuse;
`setUninstall({ removes: false })` makes it accept without removing. The demo
(`npm run demo`) starts its consoles with a loader on port 9021.
