/*
 * Host harness for PKG Shelf's upstream compatibility test.
 *
 * Runs the console side of PKG Manager's Direct Install from the real upstream
 * sources (ws_upload.c, ws_stream.c, stream_server.c, tests/ps5_sim.c): it opens
 * an owner-bound live session exactly as POST /api/upload/init does, waits for
 * an external uploader on the WebSocket port, replays the PS5 installer's
 * request pattern against the stream server and finally checks every byte
 * against the source file, which forces resends of evicted segments.
 *
 * Built by test/upstream-compat.test.mjs against a PKG Manager checkout
 * (PKG_MANAGER_SRC). This file contains no upstream code.
 *
 * usage: live_server <file> <ws-port> <slots> <owner-hex>
 * stdout: "READY <session-id> <ws-port>" then "RESULT key=value ..."
 */
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "ps5_sim.h"
#include "smb_client.h"
#include "stream_server.h"
#include "ws_stream.h"
#include "ws_upload.h"

/* SMB shares are not part of this test: every entry point fails closed. */
int smb_client_parse_pkg(const char *path, pkg_detail_t *out) { (void)path; (void)out; return -1; }
ssize_t smb_client_pread(const char *path, void *buf, size_t size, uint64_t offset) { (void)path; (void)buf; (void)size; (void)offset; return -1; }
int smb_client_get_icon(const char *path, uint8_t **data, size_t *size) { (void)path; (void)data; (void)size; return -1; }
void smb_client_sanitize_config(smb_share_config_t *cfg) { (void)cfg; }
int smb_client_scan_share(const smb_share_config_t *cfg, smb_pkg_callback_t cb, void *user) { (void)cfg; (void)cb; (void)user; return -1; }
int smb_client_count_pkg_files(const smb_share_config_t *cfg) { (void)cfg; return -1; }
int smb_client_calc_checksum(const char *url, char *out, size_t max) { (void)url; (void)out; (void)max; return -1; }
smb_file_session_t *smb_file_session_open(const char *url) { (void)url; return NULL; }
ssize_t smb_file_session_read(smb_file_session_t *session, void *buf, size_t count, uint64_t offset) { (void)session; (void)buf; (void)count; (void)offset; return -1; }
uint64_t smb_file_session_get_size(smb_file_session_t *session) { (void)session; return 0; }
uint64_t smb_file_session_get_mtime(smb_file_session_t *session) { (void)session; return 0; }
void smb_file_session_close(smb_file_session_t *session) { (void)session; }

int main(int argc, char **argv) {
    if (argc < 5) {
        fprintf(stderr, "usage: %s <file> <ws-port> <slots> <owner>\n", argv[0]);
        return 2;
    }
    setvbuf(stdout, NULL, _IOLBF, 0);
    const char *path = argv[1];
    const char *owner = argv[4];
    struct stat st;
    if (stat(path, &st) != 0) { perror("stat"); return 2; }
    uint64_t total = (uint64_t)st.st_size;
    const char *base = strrchr(path, '/');
    base = base ? base + 1 : path;

    ws_live_reset_for_tests();
    ws_live_set_timeout_sec(120);
    ws_live_set_slots(atoi(argv[3]));
    setenv("WS_DIRECT_PORT", argv[2], 1);

    char sid[WS_DIRECT_SESSION_ID_MAX] = {0};
    if (ws_direct_init_owned(base, total, owner, "", sid, sizeof(sid)) != 0 || ws_direct_ensure_listener() != 0) {
        printf("RESULT error=init\n");
        return 1;
    }
    printf("READY %s %d\n", sid, ws_direct_listener_port());

    if (ws_live_wait_header(120) != 0) {
        printf("RESULT error=header_timeout\n");
        return 1;
    }
    char uri[128];
    snprintf(uri, sizeof(uri), "live:%s", sid);
    if (stream_server_session_start_ex(uri, "package-harness-1.pkg") != 0) {
        printf("RESULT error=stream_start\n");
        return 1;
    }

    ps5_sim_target_t target;
    memset(&target, 0, sizeof(target));
    target.host = "127.0.0.1";
    target.port = STREAM_SERVER_PORT;
    target.path = "/stream/install/package-harness-1.pkg";
    target.content_id = "EP9000-PKGS90001_00-COMPATHARNESS001";
    target.check_crc = 1;
    target.header_repeats = 3;
    target.reqs_per_header = 2;
    target.parallel = 2;
    target.chunk_size = PS5_SIM_DEFAULT_CHUNK;
    target.total_size = total;
    ps5_sim_stats_t stats;
    memset(&stats, 0, sizeof(stats));
    int replay_rc = ps5_sim_replay(&target, &stats, NULL);

    /* Byte-exact pass over the whole session. Segments that were evicted while
     * the installer moved on must be supplied again by the uploader. */
    uint64_t mismatches = 0, verified = 0;
    int fd = open(path, O_RDONLY);
    uint8_t *expected = malloc(WS_LIVE_SEG_SIZE);
    uint8_t *actual = malloc(WS_LIVE_SEG_SIZE);
    if (fd < 0 || !expected || !actual || ws_live_attach() != 0) {
        printf("RESULT error=verify_setup\n");
        return 1;
    }
    for (uint64_t off = 0; off < total; off += WS_LIVE_SEG_SIZE) {
        size_t want = total - off < WS_LIVE_SEG_SIZE ? (size_t)(total - off) : WS_LIVE_SEG_SIZE;
        long got = ws_live_read(off, actual, want);
        if (got != (long)want || pread(fd, expected, want, (off_t)off) != (ssize_t)want || memcmp(expected, actual, want) != 0) mismatches++;
        else verified += want;
    }
    ws_live_detach();
    close(fd);

    char status[768] = {0};
    ws_direct_get_status(status, sizeof(status));
    printf("RESULT replay_rc=%d failures=%d header_ok=%d bulk_ok=%d crc_404=%d delivered=%llu verified=%llu mismatches=%llu total=%llu\n",
           replay_rc, stats.failures, stats.header_ok, stats.bulk_ok, stats.crc_404,
           (unsigned long long)stats.total_delivered, (unsigned long long)verified,
           (unsigned long long)mismatches, (unsigned long long)total);
    printf("STATUS %s\n", status);
    int ok = replay_rc == 0 && stats.failures == 0 && mismatches == 0 && verified == total;
    stream_server_session_stop();
    ws_direct_listener_stop();
    return ok ? 0 : 1;
}
