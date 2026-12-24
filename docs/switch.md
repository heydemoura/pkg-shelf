# Nintendo Switch

PKG Shelf shows Nintendo Switch games (NSP, NSZ, XCI and XCZ) on the same shelf
as PS4 and PS5 games, and installs them to a Switch that runs
[DBI](https://github.com/rashevskyv/dbi). Nintendo Switch 2 packages are not
supported.

## Set up

1. **Settings > Library folders:** add the folder that holds your Switch games.
2. **Keys:** the metadata inside Switch packages is encrypted. Dump `prod.keys`
   from your own console with Lockpick_RCM and put it in PKG Shelf's data
   folder, or in `~/.switch/`, or name its path in **Settings**, with
   `--switch-keys` or with `PKGSHELF_SWITCH_KEYS`. PKG Shelf comes with no keys,
   never sends yours anywhere and never shows them.
3. **Consoles > Add console > Nintendo Switch:** open DBI on the console, choose
   **Run FTP server**, and enter the address it shows. The port is 5000 by default; any
   other port works too.

## What is read from a package

Title in every language, publisher, icon, version, required system version,
SDK and installed size come from the package itself (its content list, CNMT, and
its control data, NACP). Updates and DLC are grouped under their game by title
ID. DLC packages carry no name of their own, so theirs comes from the file name.

Without keys, or when a package needs newer keys than the file has, the package
is listed from its file name (`Name [0100000000010000][v0].nsp`), without an
icon, and its page says why. Dump the keys again after a system update; PKG
Shelf reads those packages again when the file changes.

## How installs work

DBI's FTP server installs the packages uploaded to it. PKG Shelf uploads
the package from the server's disk and shows the progress.

- DBI closes its FTP server when an install session ends. PKG Shelf keeps one
  session open for the whole queue, so queue everything first and open DBI once.
- When DBI isn't open, an install waits up to 10 minutes for you to choose
  **Run FTP server**.
- Keep the console awake and DBI in front until the queue is done.
- A canceled or interrupted upload can't be resumed; it starts over.

## Limits

- DBI doesn't tell PKG Shelf what is installed or how much space is free. The
  *installed* badges show what PKG Shelf itself installed. If you delete a game
  on the console, choose **Mark as not installed** on its page.
- Uninstall games on the console: PKG Shelf can't do it.
- The Switch has no trophies.
