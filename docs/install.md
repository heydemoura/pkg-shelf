# Installing PKG Shelf

PKG Shelf comes three ways. Each one carries everything it needs, Node.js
included: nothing else to install.

| | Download | Best for |
| --- | --- | --- |
| Windows | `PKG-Shelf-<version>-windows-x64.exe` | a Windows PC |
| Linux | `PKG-Shelf-<version>-x86_64.AppImage` | a Linux desktop, a Steam Deck in desktop mode |
| Docker | `ghcr.io/heydemoura/pkg-shelf` | a NAS or a home server, linux/amd64 and linux/arm64 |

The programs are on the repository's Releases page, with `SHA256SUMS` to check
them against. Whichever you pick, PKG Shelf is a page you open in a browser:
`http://localhost:8833` on the computer it runs on, `http://<its address>:8833`
from your phone or another computer.

## Your library folders

PKG Shelf reads `.pkg` files from the folders you give it, and everything below
them. It only reads them; it never moves, renames or changes a file.

- **Settings > Library folders > Browse** picks a folder; on Windows the drives
  (C:, D:, ...) are at the top. You can also type a path: `D:\PS5`,
  `/mnt/games/ps4`.
- Or pass folders when PKG Shelf starts for the first time:
  `--library <folder>` (repeatable), or `PKGSHELF_LIBRARY` (folders separated
  by `;` on Windows, `:` elsewhere).
- Network shares work when the computer has them mounted: a mapped drive on
  Windows, a mount point on Linux.

## Windows

1. Download `PKG-Shelf-<version>-windows-x64.exe` and run it.
2. The program isn't signed, so Windows may say *Windows protected your PC*:
   choose **More info**, then **Run anyway**.
3. A window opens with PKG Shelf's address, and PKG Shelf opens in your browser.
   The very first start of a new download can take half a minute while
   Microsoft Defender checks the program; after that it starts in about half a
   second.
   Leave the window open while you use PKG Shelf: closing it stops PKG Shelf.
   Running the program again while PKG Shelf runs just opens it in the browser.
4. Windows asks whether PKG Shelf may use the network. Allow private networks if
   you want to open PKG Shelf from your phone. Installs don't need it: PKG
   Shelf connects to the consoles, never the other way round.

To stop it, close its window, or use **Settings > Stop PKG Shelf**.

Where its files go:

| | |
| --- | --- |
| `%LOCALAPPDATA%\PKG Shelf\data` | settings, catalogue, icons, trophies, install history |
| `%LOCALAPPDATA%\PKG Shelf\app` | the app itself, unpacked on first start (about 2 MB) |

- **Updating:** run the new `.exe`. Your data stays; the old app copy is removed.
- **Starting with Windows:** put a shortcut to the `.exe` in `shell:startup`,
  with `--no-open` after the path so the browser stays closed.
- **Uninstalling:** delete the `.exe` and the `%LOCALAPPDATA%\PKG Shelf` folder.

## Linux: AppImage

```sh
chmod +x PKG-Shelf-*-x86_64.AppImage
./PKG-Shelf-*-x86_64.AppImage
```

PKG Shelf opens in your browser. Started from a terminal, it runs until you
press Ctrl+C. Started from a file manager or an app menu, it has no window:
stop it with **Settings > Stop PKG Shelf**. Running it again while it runs
just opens it in the browser.

- Data: `~/.local/share/pkg-shelf` (`$XDG_DATA_HOME/pkg-shelf`).
- AppImages need FUSE 2 (`libfuse2` or `fuse2` on most distributions). Without
  it, run `./PKG-Shelf-*-x86_64.AppImage --appimage-extract-and-run`.
- For a menu entry, use AppImageLauncher or Gear Lever, or copy the AppImage to
  `~/Applications`.
- Options go after the file name: `./PKG-Shelf-*.AppImage --port 9000 --no-open`.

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
- `/data` holds settings, catalogue, icons and install history. Keep it on a
  volume.
- PKG Shelf runs as user 1000 in the container. If your package folders are
  readable only by another user, add `--user <uid>:<gid>`, and give that user
  a `/data` it can write to.
- Behind a reverse proxy, pass its address so wrong passwords are counted per
  visitor: add `--trust-proxy <proxy address>` after the image name.
- Tags: `latest`, `<major>.<minor>`, `<version>`. Release candidates
  (`<version>-rc.N`) only get their own tag.
- If the image is private (it is while the repository is), sign in once with
  `docker login ghcr.io` and a GitHub token that can read packages.

## Options

Every way of running PKG Shelf takes the same options (`--help` lists them):
`--port`, `--host`, `--data`, `--library`, `--trust-proxy`, `--clear-password`,
and `--no-open` for the Windows program and the AppImage, which start in desktop
mode (`--desktop`). The [README](../README.md#options) has the full table.

Forgot your password? Stop PKG Shelf, run it once with `--clear-password`, then
start it again (Docker: `docker stop pkg-shelf`, then
`docker run --rm -v pkg-shelf-data:/data ghcr.io/heydemoura/pkg-shelf --clear-password`,
then `docker start pkg-shelf`).

## Building them yourself

On Linux x64, from a checkout:

```sh
npm ci
node packaging/build.mjs                    # both programs, into dist/
node packaging/build.mjs --target windows   # or only one: windows, appimage
docker build -t pkg-shelf .                 # the image
```

`packaging/build.mjs` downloads the Node.js it bundles (checked against
nodejs.org's checksums) and, for the AppImage, appimagetool, caching both in
`.cache/dist`.

- **Windows program:** a copy of `node.exe` with PKG Shelf's icon and name, and
  PKG Shelf packed inside it (a Node.js
  [single executable application](https://nodejs.org/api/single-executable-applications.html)).
  On start, `packaging/sea/main.cjs` unpacks the app into the user's app-data
  folder, once per build, and runs it. The build checks that the program's
  sections and relocations still match `node.exe`'s.
- **AppImage:** Node.js and the app in an AppDir; `packaging/appimage/AppRun`
  starts it.

## Releases

Bump `version` in `package.json`, then push a tag for it: `v1.2.3`, or
`v1.2.3-rc.1` for a release candidate. `.github/workflows/release.yml` then:

1. Runs the tests, builds both programs and runs the AppImage.
2. Runs the Windows program on a Windows machine: it must start, scan two
   packages, list the drives, serve the page and stop.
3. Builds the image for linux/amd64 and linux/arm64, pushes it to ghcr.io and
   runs it.
4. Publishes the GitHub release with the programs and `SHA256SUMS`. Release
   candidates are marked as pre-releases.

Nothing runs on pushes or pull requests. Run the workflow by hand to build and
test the programs without publishing anything.
