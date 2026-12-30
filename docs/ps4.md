# PlayStation 4

PKG Shelf sends PS4 packages (games, updates and DLC) to a PS4 over FTP. The
console needs [GoldHEN](https://github.com/GoldHEN/GoldHEN) 2.3 or newer, or
another homebrew enabler with an FTP server and a package installer that reads
`/data/pkg`.

FTP can only copy files, so an install has two steps: PKG Shelf copies the
package to the console, and you install it there.

## Set up

1. On the PS4, turn on the FTP server in GoldHEN > Server Settings.
2. In GoldHEN > Debug Settings, set the source of the Package Installer to
   **HDD** or **All**. Versions without that setting look in `/data/pkg` already.
3. In PKG Shelf, **Consoles > Add console > PlayStation 4**, and enter the
   console's IP address. The port is 2121 by default.

Only a PS4 is accepted. Before adding one, PKG Shelf reads a system library
(`/system/common/lib/libkernel.sprx`) and checks that it has the PS4's format.
A PS5, whose FTP server commonly uses the same port, or any other FTP server is
refused. The check runs again whenever the console comes back online and before
every copy, because an address can pass to another device.

## How installs work

1. Pick the PS4 as the install target, open a PS4 game and press **Copy**. PS5
   and Switch packages can't be sent to it.
2. PKG Shelf copies the package to `/data/pkg`. It has the extension `.part`
   until the last byte has arrived and the size on the console is right.
3. On the PS4, open **Package Installer** in GoldHEN > Debug Settings and install
   it. Install the game before its update and DLC.
4. Delete the package from `/data/pkg` afterwards: the installed game doesn't
   need it, and it takes as much room as the game.

A canceled or failed copy is removed from the console. It can't be resumed; it
starts over.

## What PKG Shelf knows about the console

It looks for the files of installed games on the internal drive and on external
drives, when the console comes online, after a copy, every few minutes while
PKG Shelf is open, and when you press **Refresh**. An installed update is
recognised by its size. When the size differs from the one on the shelf, the
update is offered again, as PKG Shelf can't tell which version is installed.

## Limits

- The PS4 doesn't report its free space over FTP. When the drive fills up, the
  copy fails and what was copied is removed. Installing needs room for the game
  a second time, until the copy is deleted.
- Uninstall games on the console.
- PS4 trophies can't be read.
- Keep the console awake while it copies: its FTP server stops in rest mode.
