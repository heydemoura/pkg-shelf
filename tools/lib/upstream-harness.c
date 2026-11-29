/* SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The console side of PKG Manager's Direct Install, for real: the UNMODIFIED
 * upstream sources (install queue, installer, WebSocket upload transport,
 * live segment cache, package parser, app database reader; GPL-3.0) linked
 * into a host process and driven over stdin.
 *
 * tools/lib/upstream-diff.mjs runs the same scenarios against this process
 * and against tools/mock-console.mjs and compares what an uploader observes.
 *
 * What is NOT upstream here:
 *   - the REST layer (src/http_server.c needs libmicrohttpd): commands below
 *     call the functions its routes call;
 *   - the PS5 system installer: upstream's own host build reads the stream
 *     sequentially and reports the package playable when it reaches the end;
 *   - SMB: stubbed, every entry point fails closed.
 *
 * Usage: upstream-harness <ws-port> [slots]
 * Upstream logs to stdout as well, so every reply is one line starting "@@".
 *
 *   enqueue <json>                      install_queue_add_json       -> rc [ids]
 *   queue                               install_queue_to_json
 *   open <id> <total> <owner> <file>    install_queue_open_upload    -> rc sid offset
 *   meta <owner> <sid> <tid> <ver> <kind> <title>   ws_direct_set_metadata ("-" = empty)
 *   attach <id> <owner> <live-path>     install_queue_attach         -> rc
 *   cancel|retry <id>, clear, heartbeat|disconnect <owner>
 *   status                              ws_direct_get_status
 *   poll                                installer_status_to_json
 *   ucancel <owner> <sid>               ws_direct_cancel_owned       -> rc
 *   finish                              ws_direct_finish_session     -> rc path
 *   check <tid> <kind> <cid|-> <ver|->  pkg_scanner_check_install_eligibility
 *   quit
 */
#include "install_queue.h"
#include "installer.h"
#include "pkg_scanner.h"
#include "pkg_cache.h"
#include "ws_upload.h"
#include "ws_stream.h"
#include "smb_client.h"

#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int smb_client_find_share_cfg(const char *u, smb_share_config_t *c) { (void)u; (void)c; return -1; }
void smb_client_sanitize_config(smb_share_config_t *c) { (void)c; }
int smb_client_test_connection(const smb_share_config_t *c, char *e, size_t n) { (void)c; (void)e; (void)n; return -1; }
int smb_client_scan_share(const smb_share_config_t *c, smb_pkg_callback_t cb, void *u) { (void)c; (void)cb; (void)u; return -1; }
int smb_client_count_pkg_files(const smb_share_config_t *c) { (void)c; return 0; }
ssize_t smb_client_pread(const char *u, void *b, size_t n, uint64_t o) { (void)u; (void)b; (void)n; (void)o; return -1; }
int smb_client_stat(const char *u, uint64_t *s, uint32_t *m) { (void)u; (void)s; (void)m; return -1; }
int smb_client_calc_checksum(const char *u, char *o, size_t n) { (void)u; (void)o; (void)n; return -1; }
int smb_client_parse_pkg(const char *u, pkg_detail_t *d) { (void)u; (void)d; return -1; }
int smb_client_get_icon(const char *u, uint8_t **d, size_t *s) { (void)u; (void)d; (void)s; return -1; }
smb_file_session_t *smb_file_session_open(const char *u) { (void)u; return NULL; }
ssize_t smb_file_session_read(smb_file_session_t *s, void *b, size_t n, uint64_t o) { (void)s; (void)b; (void)n; (void)o; return -1; }
uint64_t smb_file_session_get_size(smb_file_session_t *s) { (void)s; return 0; }
uint64_t smb_file_session_get_mtime(smb_file_session_t *s) { (void)s; return 0; }
void smb_file_session_close(smb_file_session_t *s) { (void)s; }

static char line[600000];
static char out[900000];
static size_t out_len;

static void emit(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(out + out_len, sizeof(out) - out_len, fmt, ap);
    va_end(ap);
    if (n > 0 && (size_t)n < sizeof(out) - out_len) out_len += (size_t)n;
}

static const char *dash(const char *value) { return strcmp(value, "-") ? value : ""; }

int main(int argc, char **argv) {
    int port = argc > 1 ? atoi(argv[1]) : WS_DIRECT_DEFAULT_PORT;
    if (argc > 2) ws_live_set_slots(atoi(argv[2]));
    setvbuf(stdout, NULL, _IOLBF, 0);
    pkg_cache_init();
    if (installer_init("http://127.0.0.1:8844/") != 0 || ws_direct_listener_start(port) != 0) {
        puts("@@ERR startup");
        return 1;
    }
    puts("@@READY");

    while (fgets(line, sizeof(line), stdin)) {
        size_t n = strlen(line);
        while (n && (line[n - 1] == '\n' || line[n - 1] == '\r')) line[--n] = 0;
        char *arg = strchr(line, ' ');
        if (arg) *arg++ = 0;
        else arg = line + n;
        if (!strcmp(line, "quit")) break;
        out_len = 0;
        out[0] = 0;

        if (!strcmp(line, "enqueue")) {
            uint64_t ids[INSTALL_QUEUE_MAX_JOBS];
            size_t count = 0;
            int rc = install_queue_add_json(arg, ids, &count);
            emit("%d", rc);
            for (size_t i = 0; !rc && i < count; i++) emit(" %llu", (unsigned long long)ids[i]);
        } else if (!strcmp(line, "queue")) {
            char *json = install_queue_to_json();
            emit("%s", json ? json : "null");
            free(json);
        } else if (!strcmp(line, "open")) {
            unsigned long long id = 0, total = 0;
            char owner[128] = {0}, sid[64] = {0};
            int used = 0;
            sscanf(arg, "%llu %llu %127s %n", &id, &total, owner, &used);
            int rc = install_queue_open_upload(id, owner, arg + used, total, sid, sizeof(sid));
            emit("%d %s %llu", rc, rc ? "-" : sid, (unsigned long long)ws_live_get_resume_offset());
        } else if (!strcmp(line, "meta")) {
            char owner[128] = {0}, sid[64] = {0}, title_id[64] = {0}, version[32] = {0}, kind[16] = {0};
            int used = 0;
            sscanf(arg, "%127s %63s %63s %31s %15s %n", owner, sid, title_id, version, kind, &used);
            ws_direct_set_metadata(owner, sid, arg + used, dash(title_id), dash(version), dash(kind));
            emit("0");
        } else if (!strcmp(line, "attach")) {
            unsigned long long id = 0;
            char owner[128] = {0}, path[128] = {0};
            sscanf(arg, "%llu %127s %127s", &id, owner, path);
            emit("%d", install_queue_attach(id, owner, path));
        } else if (!strcmp(line, "cancel")) {
            emit("%d", install_queue_cancel(strtoull(arg, NULL, 10)));
        } else if (!strcmp(line, "retry")) {
            emit("%d", install_queue_retry(strtoull(arg, NULL, 10)));
        } else if (!strcmp(line, "clear")) {
            install_queue_clear_finished();
            emit("0");
        } else if (!strcmp(line, "heartbeat")) {
            install_queue_heartbeat(arg);
            emit("0");
        } else if (!strcmp(line, "disconnect")) {
            install_queue_disconnect(arg);
            emit("0");
        } else if (!strcmp(line, "status")) {
            char status[768] = {0};
            ws_direct_get_status(status, sizeof(status));
            emit("%s", status);
        } else if (!strcmp(line, "poll")) {
            char *json = installer_status_to_json();
            emit("%s", json ? json : "null");
            free(json);
        } else if (!strcmp(line, "ucancel")) {
            char owner[128] = {0}, sid[64] = {0};
            sscanf(arg, "%127s %63s", owner, sid);
            emit("%d", ws_direct_cancel_owned(owner, dash(sid)));
        } else if (!strcmp(line, "finish")) {
            char path[640] = {0};
            int rc = ws_direct_finish_session(path, sizeof(path));
            emit("%d %s", rc, rc ? "-" : path);
        } else if (!strcmp(line, "check")) {
            pkg_detail_t pkg;
            pkg_install_eligibility_t eligibility;
            char content_id[64] = {0}, version[32] = {0};
            memset(&pkg, 0, sizeof(pkg));
            sscanf(arg, "%31s %15s %63s %31s", pkg.title_id, pkg.pkg_type_str, content_id, version);
            snprintf(pkg.content_id, sizeof(pkg.content_id), "%s", dash(content_id));
            snprintf(pkg.app_version, sizeof(pkg.app_version), "%s", dash(version));
            pkg.pkg_type = !strcmp(pkg.pkg_type_str, "update") ? PKG_TYPE_UPDATE :
                           !strcmp(pkg.pkg_type_str, "dlc") ? PKG_TYPE_DLC : PKG_TYPE_BASE;
            pkg_scanner_check_install_eligibility(&pkg, &eligibility);
            emit("{\"can_install\":%s,\"install_disabled_reason\":\"%s\",\"is_installed\":%s,\"installed_version\":\"%s\"}",
                 eligibility.can_install ? "true" : "false", eligibility.disabled_reason,
                 eligibility.is_installed ? "true" : "false", eligibility.installed_version);
        } else {
            emit("ERR unknown command");
        }
        printf("@@%s\n", out);
        fflush(stdout);
    }
    ws_direct_cancel_session();
    ws_direct_listener_stop();
    installer_shutdown();
    return 0;
}
