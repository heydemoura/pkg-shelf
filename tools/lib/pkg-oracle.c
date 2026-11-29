/* SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Native oracle for fixture tests: runs the UNMODIFIED package parser of
 * itsPLK's PKG Manager (src/pkg_parser.c, GPL-3.0) over files and prints what
 * it sees, one JSON object per line.
 *
 * Built on demand by tools/lib/oracle.mjs against an upstream checkout; the
 * binary lands in .cache/. Only the three SMB entry points and the multipart
 * header check are stubbed (local files only), as in the parser's host tests.
 *
 * Output per file:
 *   {"path":..., "rc":0, <pkg_parser_parse fields>,
 *    "mem":{"rc":0,"stage":0, <pkg_parser_parse_mem over the first 1 MiB>}}
 * The "mem" object is what a console can know from segment 0 of a Direct
 * Install upload.
 */
#include "pkg_parser.h"
#include "multipart.h"
#include "smb_client.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int smb_client_parse_pkg(const char *path, pkg_detail_t *out) { (void)path; (void)out; return -1; }
ssize_t smb_client_pread(const char *path, void *buf, size_t size, uint64_t offset) {
    (void)path; (void)buf; (void)size; (void)offset;
    return -1;
}
int smb_client_get_icon(const char *path, uint8_t **data, size_t *size) { (void)path; (void)data; (void)size; return -1; }

/* From upstream src/multipart.c. */
int multipart_is_valid_header(const multipart_header_t *hdr) {
    if (!hdr) return 0;
    if (memcmp(hdr->magic, MULTIPART_MAGIC, MULTIPART_MAGIC_LEN) != 0) return 0;
    if (hdr->header_version != 1) return 0;
    if (hdr->total_parts == 0 || hdr->part_index == 0 || hdr->part_index > hdr->total_parts) return 0;
    if (hdr->compression_type != MULTIPART_COMPRESSION_NONE &&
        hdr->compression_type != MULTIPART_COMPRESSION_DEFLATE) return 0;
    if (hdr->chunk_size > 64 * 1024 * 1024) return 0;
    return 1;
}

static void put_string(const char *key, const char *value, int comma) {
    printf("\"%s\":\"", key);
    for (const unsigned char *p = (const unsigned char *)value; *p; p++) {
        if (*p == '"' || *p == '\\') printf("\\%c", *p);
        else if (*p < 0x20) printf("\\u%04x", *p);
        else putchar(*p);
    }
    printf("\"%s", comma ? "," : "");
}

static void put_detail(const pkg_detail_t *d) {
    put_string("title_id", d->title_id, 1);
    put_string("title_name", d->title_name, 1);
    put_string("content_id", d->content_id, 1);
    put_string("app_version", d->app_version, 1);
    put_string("pkg_type", d->pkg_type_str, 1);
    put_string("category", d->category, 1);
    put_string("localized_titles", d->localized_titles, 1);
    put_string("default_language", d->default_language, 1);
    printf("\"sdk_version\":%u,\"file_size\":%llu,\"total_pkg_size\":%llu,\"icon_offset\":%llu,"
           "\"icon_size\":%u,\"has_icon\":%d,\"is_valid\":%d,\"is_multipart\":%d",
           d->sdk_version, (unsigned long long)d->file_size, (unsigned long long)d->total_pkg_size,
           (unsigned long long)d->icon_offset, d->icon_size, d->has_icon, d->is_valid, d->is_multipart);
}

int main(int argc, char **argv) {
    static pkg_detail_t detail, mem;
    static uint8_t prefix[1024 * 1024];
    for (int i = 1; i < argc; i++) {
        memset(&detail, 0, sizeof(detail));
        int rc = pkg_parser_parse(argv[i], &detail);
        printf("{");
        put_string("path", argv[i], 1);
        printf("\"rc\":%d,", rc);
        put_detail(&detail);

        FILE *f = fopen(argv[i], "rb");
        size_t got = f ? fread(prefix, 1, sizeof(prefix), f) : 0;
        if (f) fclose(f);
        int stage = -1;
        memset(&mem, 0, sizeof(mem));
        int mrc = pkg_parser_parse_mem(prefix, got, detail.file_size, "live:oracle", &mem, &stage);
        printf(",\"mem\":{\"rc\":%d,\"stage\":%d,", mrc, stage);
        put_detail(&mem);
        printf("}}\n");
    }
    return 0;
}
