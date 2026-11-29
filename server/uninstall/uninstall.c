/* Uninstalls one game from a PS5: the app, then its update and DLC.
 *
 * PKG Shelf sends this payload to the console's ELF loader (port 9021). The
 * loader runs it with its output connected to the same connection, so PKG
 * Shelf reads the result lines below. The loader passes no arguments: PKG
 * Shelf writes the title ID into `request`, right after the marker, before
 * sending (see uninstall.js). Saved data is not touched.
 *
 * Output, one line each, read by PKG Shelf:
 *   PKGSHELF uninstall 1          payload started (protocol version)
 *   PKGSHELF title=PPSA01234      the title it was given
 *   PKGSHELF init=0x00000000      sceAppInstUtilInitialize
 *   PKGSHELF app=0x00000000       sceAppInstUtilAppUnInstall (0 = removed)
 *   PKGSHELF patch=0x........     update clean-up, only after the app went
 *   PKGSHELF addcont=0x........   DLC clean-up, only after the app went
 *   PKGSHELF done
 */
#include <stdio.h>
#include <string.h>

int sceUserServiceInitialize(int *priority);
int sceAppInstUtilInitialize(void);
int sceAppInstUtilAppUnInstall(const char *title_id);
/* As PKG Manager declares and calls them for its leftovers clean-up. */
int sceAppInstUtilAppUnInstallPat(const char *title_id);
int sceAppInstUtilAppUnInstallAddcont(const char *title_id);

#define MARKER "PKGSHELF-UNINSTALL-TITLE:"

/* The marker, then zeros where PKG Shelf writes the title ID. */
static volatile char request[sizeof(MARKER) + 16] = MARKER;

static int valid_title(const char *title) {
  if (strlen(title) != 9) return 0;
  for (int i = 0; i < 4; i++) {
    if (title[i] < 'A' || title[i] > 'Z') return 0;
  }
  for (int i = 4; i < 9; i++) {
    if (title[i] < '0' || title[i] > '9') return 0;
  }
  return 1;
}

int main(void) {
  char title[16] = {0};
  int rc;

  setvbuf(stdout, NULL, _IONBF, 0);
  printf("PKGSHELF uninstall 1\n");

  for (int i = 0; i < 15; i++) title[i] = request[sizeof(MARKER) - 1 + i];
  if (!valid_title(title)) {
    printf("PKGSHELF error=no-title\n");
    return 2;
  }
  printf("PKGSHELF title=%s\n", title);

  /* As PKG Manager's install helper does before using AppInstUtil. */
  int priority = 256;
  printf("PKGSHELF user=0x%08X\n", (unsigned)sceUserServiceInitialize(&priority));

  rc = sceAppInstUtilInitialize();
  printf("PKGSHELF init=0x%08X\n", (unsigned)rc);
  if (rc) return 1;

  rc = sceAppInstUtilAppUnInstall(title);
  printf("PKGSHELF app=0x%08X\n", (unsigned)rc);
  if (rc == 0) {
    printf("PKGSHELF patch=0x%08X\n", (unsigned)sceAppInstUtilAppUnInstallPat(title));
    printf("PKGSHELF addcont=0x%08X\n", (unsigned)sceAppInstUtilAppUnInstallAddcont(title));
  }
  printf("PKGSHELF done\n");
  return rc ? 1 : 0;
}
