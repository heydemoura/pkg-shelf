/* SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Native oracle for the mock console's segment cache: runs the UNMODIFIED
 * live-session code of itsPLK's PKG Manager (src/ws_stream.c, GPL-3.0) over a
 * script of operations and prints the resulting cache state after each one.
 * test/mock-console.test.mjs replays the same script against the JavaScript
 * port and compares line by line.
 *
 * Built on demand by tools/lib/oracle.mjs with
 *   -DUPSTREAM_WS_STREAM="<checkout>/src/ws_stream.c"
 * The upstream file is #included so its internal state is visible here.
 *
 * Script, one operation per line:
 *   C <total> <slots>   create a session
 *   W <seg>             store segment <seg> (pattern-filled, correct length)
 *   X <offset> <len>    store an arbitrary range (to exercise rejections)
 *   R <offset> <len>    read: performed when every byte is resident, otherwise
 *                       the reader "parks" on the first missing segment exactly
 *                       as ws_live_read() does before it sleeps
 *   U <seg>             a parked reader leaves <seg>
 *   F                   finish (upload complete?)
 *   A / K               abort / destroy
 * Reads never block, so a single thread is enough and the run is deterministic.
 */
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

void install_log(const char *fmt, ...) { (void)fmt; }
void stream_debug_log_ws_cache(uint64_t duplicate, uint64_t reloaded, uint64_t unread_evicted) {
    (void)duplicate; (void)reloaded; (void)unread_evicted;
}

#include UPSTREAM_WS_STREAM

/* Differs per segment, so a read served from the wrong slot shows up. */
static uint8_t pattern(uint64_t offset) { return (uint8_t)(offset * 31 + (offset >> 20) * 7); }

static void dump(const char *result) {
    printf("%s |", result);
    if (!g_lv.active) {
        printf(" inactive aborted=%d\n", g_lv.aborted);
        return;
    }
    printf(" present=");
    for (uint64_t s = 0; s < g_lv.nsegs; s++) putchar(g_lv.present[s] ? '1' : '0');
    printf(" acked=");
    for (uint64_t s = 0; s < g_lv.nsegs; s++) putchar(g_lv.acked_ever[s] ? '1' : '0');
    printf(" slots=");
    for (int i = 0; i < g_lv.nslots; i++) printf("%s%d", i ? "," : "", g_lv.slot_seg[i]);
    uint64_t resident = 0, received = 0;
    for (uint64_t s = 0; s < g_lv.nsegs; s++) {
        if (g_lv.present[s]) resident += seg_len_locked(s);
        if (g_lv.acked_ever[s]) received += seg_len_locked(s);
    }
    printf(" run_hi=%llu peak=%llu served=%llu resident=%llu received=%llu resume=%llu waiters=%d window=%d complete=%d aborted=%d\n",
           (unsigned long long)g_lv.run_hi, (unsigned long long)g_lv.peak_seg, (unsigned long long)g_lv.served,
           (unsigned long long)resident, (unsigned long long)received, (unsigned long long)ws_live_get_resume_offset(),
           ws_live_waiter_count(), ws_live_demand_window(), g_lv.upload_complete, g_lv.aborted);
}

int main(void) {
    static char line[256];
    static uint8_t buf[4 * 1024 * 1024];
    char result[128];
    while (fgets(line, sizeof(line), stdin)) {
        unsigned long long a = 0, b = 0;
        char op = line[0];
        sscanf(line + 1, "%llu %llu", &a, &b);
        if (op == 'C') {
            char sid[64];
            ws_live_reset_for_tests();
            ws_live_set_slots((int)b);
            snprintf(result, sizeof(result), "C %d", ws_live_create("oracle.pkg", a, 0, sid, sizeof(sid)));
        } else if (op == 'W') {
            uint64_t offset = a * SEG;
            uint64_t len = g_lv.active ? seg_len_locked(a) : 0;
            /* Within one segment the pattern repeats every 256 bytes. */
            for (uint64_t i = 0; i < len && i < 256; i++) buf[i] = pattern(offset + i);
            for (uint64_t done = 256; done < len; done *= 2) memcpy(buf + done, buf, done < len - done ? done : len - done);
            snprintf(result, sizeof(result), "W %d", ws_live_try_write(offset, buf, (size_t)len));
        } else if (op == 'X') {
            for (uint64_t i = 0; i < b && i < sizeof(buf); i++) buf[i] = pattern(a + i);
            snprintf(result, sizeof(result), "X %d", ws_live_try_write(a, buf, (size_t)b));
        } else if (op == 'R') {
            uint64_t count = b;
            long missing = -1;
            if (g_lv.active && a < g_lv.total) {
                if (count > g_lv.total - a) count = g_lv.total - a;
                for (uint64_t s = a / SEG; s <= (a + count - 1) / SEG; s++) {
                    if (!g_lv.present[s]) { missing = (long)s; break; }
                }
            }
            if (missing >= 0) {
                /* What a blocked ws_live_read() does before waiting. */
                if ((uint64_t)missing > g_lv.peak_seg && (uint64_t)missing < g_lv.nsegs) g_lv.peak_seg = (uint64_t)missing;
                g_lv.waiters[missing]++;
                snprintf(result, sizeof(result), "R park %ld", missing);
            } else {
                long n = ws_live_read(a, buf, (size_t)b);
                uint32_t sum = 0;
                for (long i = 0; i < n; i += 4099) sum = sum * 31 + buf[i];
                /* Sampled; the JavaScript side compares every byte of its own read. */
                int ok = 1;
                for (long i = 0; i < n; i += 61) if (buf[i] != pattern(a + (uint64_t)i)) { ok = 0; break; }
                if (n > 0 && buf[n - 1] != pattern(a + (uint64_t)n - 1)) ok = 0;
                snprintf(result, sizeof(result), "R %ld %08x %s", n, sum, ok ? "ok" : "CORRUPT");
            }
        } else if (op == 'U') {
            if (g_lv.active && a < g_lv.nsegs && g_lv.waiters[a] > 0) g_lv.waiters[a]--;
            snprintf(result, sizeof(result), "U");
        } else if (op == 'F') {
            snprintf(result, sizeof(result), "F %d", ws_live_finish());
        } else if (op == 'A') {
            ws_live_abort();
            snprintf(result, sizeof(result), "A");
        } else if (op == 'K') {
            ws_live_destroy();
            snprintf(result, sizeof(result), "K");
        } else {
            continue;
        }
        dump(result);
    }
    return 0;
}
