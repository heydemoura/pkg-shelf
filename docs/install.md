# Installing PKG Shelf

PKG Shelf comes three ways. Each one carries everything it needs: nothing else
to install.

| | Download | Best for |
| --- | --- | --- |
| Windows | `PKG-Shelf-Setup-<version>.exe` | a Windows PC |
| Linux | `PKG-Shelf-<version>-x86_64.AppImage` | a Linux desktop, a Steam Deck in desktop mode |
| Docker | `ghcr.io/heydemoura/pkg-shelf` | a NAS or a home server, linux/amd64 and linux/arm64 |

The downloads are on the repository's Releases page, with `SHA256SUMS` to
check them against.

On Windows and Linux, PKG Shelf is a desktop app (Electron): it opens in a
window of its own, and the PKG Shelf server runs inside it. While it runs, a
phone or another computer can open PKG Shelf in a browser at
`http://<the computer's address>:8833`; **Settings > PKG Shelf app** shows the
address. The Docker image is the server alone: open it in a browser.

## Your library folders

PKG Shelf reads `.pkg` (PS4, PS5) and `.nsp`, `.nsz`, `.xci`, `.xcz` (Nintendo
Switch) files from the folders you give it, and everything below
them. It only reads them; it never moves, renames or changes a file.

- **Settings > Library folders > Browse** picks a folder; on Windows the drives
  (C:, D:, ...) are at the top when there is more than one. You can also type a
  path: `D:\PS5`, `/mnt/games/ps4`.
- Or pass folders when PKG Shelf starts for the first time:
  `--library <folder>` (repeatable), or `PKGSHELF_LIBRARY` (folders separated
  by `;` on Windows, `:` elsewhere).
- Network shares work when the computer has them mounted: a mapped drive on
  Windows, a mount point on Linux.

## Windows

1. Download `PKG-Shelf-Setup-<version>.exe` and run it.
2. The installer isn't signed, so Windows may say *Windows protected your PC*:
   choose **More info**, then **Run anyway**. The first time, Microsoft
   Defender may also take half a minute to check the download.
3. It installs PKG Shelf for your user (no administrator rights), adds it to the
   Start menu and the desktop, and opens it.
4. Windows asks whether PKG Shelf may use the network. Allow private networks if
   you want to open PKG Shelf from your phone. Installs don't need it: PKG
   Shelf connects to the consoles, never the other way round.

Closing the window quits PKG Shelf; it asks first while installs are running.
Starting it again while it runs brings its window back.

| | |
| --- | --- |
| `%LOCALAPPDATA%\Programs\pkg-shelf` | the app |
| `%LOCALAPPDATA%\PKG Shelf\data` | settings, catalogue, icons, trophies, install history |
| `%LOCALAPPDATA%\PKG Shelf\pkg-shelf.log` | what PKG Shelf printed, for when something goes wrong |

- **Updating:** run the new installer. Your data stays.
- **Uninstalling:** Settings > Apps > PKG Shelf. Your data stays; delete
  `%LOCALAPPDATA%\PKG Shelf` too to remove everything.
- Coming from the first test build (`PKG-Shelf-0.1.0-rc.1-windows-x64.exe`):
  the app finds its data, and removes the copy that build had unpacked.

## Linux: AppImage

```sh
chmod +x PKG-Shelf-*-x86_64.AppImage
./PKG-Shelf-*-x86_64.AppImage
```

PKG Shelf opens in its window. Closing the window quits it; starting it again
while it runs brings the window back.

- Data and log: `~/.local/share/pkg-shelf` (`$XDG_DATA_HOME/pkg-shelf`).
- AppImages need FUSE 2 (`libfuse2` or `fuse2` on most distributions). Without
  it, run `./PKG-Shelf-*-x86_64.AppImage --appimage-extract-and-run`.
- For a menu entry, use AppImageLauncher or Gear Lever, or copy the AppImage to
  `~/Applications`.
- Options go after the file name: `./PKG-Shelf-*.AppImage --port 9000`.
- The app runs Electron without its sandbox (`--no-sandbox`), because Ubuntu
  24.04 and later block it inside AppImages. The window only shows PKG Shelf's
  own pages; links to other sites open in your browser.

## Docker

```sh
docker run -d --name pkg-shelf --restart unless-stopped \
  -p 8833:8833 \
  -v pkg-shelf-data:/data \
  -v /mnt/games:/games:ro \
  -e PKGSHELF_LIBRARY=/games \
  ghcr.io/heydemoura/pkg-shelf:latest
```

Or with Docker Compose:

```yaml
services:
  pkg-shelf:
    image: ghcr.io/heydemoura/pkg-shelf:latest
    restart: unless-stopped
    ports:
      - "8833:8833"
    volumes:
      - pkg-shelf-data:/data
      - /mnt/games/ps5:/games/ps5:ro
      - /mnt/games/ps4:/games/ps4:ro
    environment:
      PKGSHELF_LIBRARY: /games
volumes:
  pkg-shelf-data:
```

- Mount each folder that holds packages under `/games` (read-only is enough)
  and add `/games` once, with `PKGSHELF_LIBRARY` on the first start or in
  **Settings > Library folders**. Later changes are made in Settings; the
  folder browser shows the container's folders.
- Nintendo Switch games: also mount your `prod.keys`, for example
  `-v /path/to/prod.keys:/data/prod.keys:ro`, readable by the container's user. See
  [switch.md](switch.md).
- `/data` holds settings, catalogue, icons and install history. Keep it on a
  volume.
- PKG Shelf runs as user 1000 in the container. If your package folders are
  readable only by another user, add `--user <uid>:<gid>`, and give that user
  a `/data` it can write to.
- Behind a reverse proxy, pass its address so wrong passwords are counted per
  visitor: add `--trust-proxy <proxy address>` after the image name.
- Tags: `latest`, `<major>.<minor>`, `<version>`. Release candidates
  (`<version>-rc.N`) only get their own tag.

## Options

Every way of running PKG Shelf takes the same options (`--help` lists them):
`--port`, `--host`, `--data`, `--library`, `--switch-keys`, `--trust-proxy` and
`--clear-password`. The desktop app passes them on from its command line (a
shortcut's target, or after the AppImage's name). The
[README](../README.md#options) has the full table. If another PKG Shelf already
uses the port, the desktop app takes the next free one.

Forgot your password? Quit PKG Shelf, start it once with `--clear-password`
(the desktop app confirms it in a message), then start it as usual. Docker:
`docker stop pkg-shelf`, then
`docker run --rm -v pkg-shelf-data:/data ghcr.io/heydemoura/pkg-shelf --clear-password`,
then `docker start pkg-shelf`.

## Building them yourself

From a checkout:

```sh
npm ci                                      # the web app's tools
npm ci --prefix desktop                     # Electron and electron-builder
npm run desktop                             # run the desktop app from the checkout (after npm run build)
node desktop/build.mjs                      # the desktop app for this system, into dist/
node desktop/build.mjs --windows --linux    # both (the Windows one needs Wine on Linux)
docker build -t pkg-shelf .                 # the image
```

`desktop/` holds the desktop app: `main.mjs` (Electron's main process: starts
the server, opens the window, single instance, quitting), `preload.cjs` (what
the page may ask of the app) and `lib.mjs` (the parts the tests cover).
`desktop/build.mjs` stages what the app needs (the server, the built web app,
`desktop/`) and packs it with electron-builder: an NSIS installer for Windows
(per user) and an AppImage for Linux. Electron and its tools live in
`desktop/package.json`, so the server and the Docker image don't carry them.

## Releases

Bump `version` in `package.json`, then push a tag for it: `v1.2.3`, or
`v1.2.3-rc.1` for a release candidate. `.github/workflows/release.yml` then:

1. On Linux: runs the tests, builds the AppImage and runs it on a virtual
   screen (it must scan two packages and quit).
2. On Windows: builds the installer, installs it silently, starts PKG Shelf
   (it must scan two packages and list the drives), closes it like the window's
   close button, and uninstalls it (the data must stay).
3. Builds the image for linux/amd64 and linux/arm64, pushes it to ghcr.io and
   runs it.
4. Publishes the GitHub release with the installer, the AppImage and
   `SHA256SUMS`. Release candidates are marked as pre-releases.

Nothing runs on pushes or pull requests. Run the workflow by hand to build and
test the apps without publishing anything.
