/* SPDX-License-Identifier: GPL-3.0-or-later
 *
 * PKG Shelf - glue around PKG Manager's package parser.
 *
 * vendor/pkg-manager/pkg_parser.c is the unmodified parser of PKG Manager
 * (https://github.com/itsPLK/ps5-pkg-manager, GPL-3.0, pinned in
 * vendor/pkg-manager/README.md). This file only supplies what that
 * translation unit expects from the rest of PKG Manager and from the
 * operating system:
 *
 *   1. SMB entry points, stubbed to fail closed: PKG Shelf reads local files.
 *   2. multipart_is_valid_header(), copied from upstream src/multipart.c.
 *   3. WebAssembly only: open/pread/fstat/close, forwarded to four host
 *      imports implemented in index.js. build.sh compiles pkg_parser.c with
 *      -Dopen=pkgshelf_open (and so on), so the vendored source stays as is.
 *   4. WebAssembly only: the exported entry points and a description of
 *      pkg_detail_t, so the host never hard-codes struct offsets.
 *
 * Parts 1 and 2 also build natively: test/parser.test.mjs links them with the
 * same pkg_parser.c to check the WebAssembly build against a native one.
 */

#include "pkg_parser.h"
#include "multipart.h"
#include "smb_client.h"

#include <stdlib.h>
#include <string.h>

/* ---- 1. SMB: not available, fail closed -------------------------------- */

int smb_client_parse_pkg(const char *smb_url, pkg_detail_t *out_detail) {
    (void)smb_url;
    (void)out_detail;
    return -1;
}

ssize_t smb_client_pread(const char *smb_url, void *buf, size_t count, uint64_t offset) {
    (void)smb_url;
    (void)buf;
    (void)count;
    (void)offset;
    return -1;
}

int smb_client_get_icon(const char *smb_url, uint8_t **out_data, size_t *out_size) {
    (void)smb_url;
    (void)out_data;
    (void)out_size;
    return -1;
}

/* ---- 2. Multipart header validation ------------------------------------ */

/* Copied verbatim from PKG Manager, src/multipart.c (lines 23-42 at the
 * pinned commit), Copyright (C) the PKG Manager authors, GPL-3.0. The rest of
 * that file (virtual streams, miniz, SMB) is not needed by the parser. */
int multipart_is_valid_header(const multipart_header_t *hdr) {
    if (!hdr) return 0;
    if (memcmp(hdr->magic, MULTIPART_MAGIC, MULTIPART_MAGIC_LEN) != 0) {
        return 0;
    }
    if (hdr->header_version != 1) {
        return 0;
    }
    if (hdr->total_parts == 0 || hdr->part_index == 0 || hdr->part_index > hdr->total_parts) {
        return 0;
    }
    if (hdr->compression_type != MULTIPART_COMPRESSION_NONE &&
        hdr->compression_type != MULTIPART_COMPRESSION_DEFLATE) {
        return 0;
    }
    if (hdr->chunk_size > 64 * 1024 * 1024) {
        return 0;
    }
    return 1;
}

#ifdef __wasm__

#include <fcntl.h>
#include <sys/stat.h>

#ifndef PKGSHELF_SOURCE_ID
#error "PKGSHELF_SOURCE_ID is not defined: build with server/parser/build.sh"
#endif

#define HOST_IMPORT(name) __attribute__((import_module("pkgshelf"), import_name(#name)))
#define EXPORT(name) __attribute__((export_name(#name)))

/* ---- 3. File I/O through the host -------------------------------------- */

/* The host owns the one file a call is about and hands out a single
 * descriptor for it. open() deliberately passes no path: the guest cannot
 * name a file, so it cannot reach any other one. */
HOST_IMPORT(open) int32_t host_open(void);
HOST_IMPORT(pread) int32_t host_pread(int32_t fd, void *buf, uint32_t count, int64_t offset);
HOST_IMPORT(fstat) int32_t host_fstat(int32_t fd, int64_t *size_and_mtime);
HOST_IMPORT(close) int32_t host_close(int32_t fd);

int pkgshelf_open(const char *path, int flags, ...);
ssize_t pkgshelf_pread(int fd, void *buf, size_t count, off_t offset);
int pkgshelf_fstat(int fd, struct stat *st);
int pkgshelf_close(int fd);

_Static_assert(sizeof(off_t) == 8, "file offsets must be 64-bit");
_Static_assert(sizeof(((struct stat *)0)->st_size) == 8, "file sizes must be 64-bit");

int pkgshelf_open(const char *path, int flags, ...) {
    (void)path;
    return flags == O_RDONLY ? host_open() : -1;
}

ssize_t pkgshelf_pread(int fd, void *buf, size_t count, off_t offset) {
    return host_pread(fd, buf, count, offset);
}

int pkgshelf_fstat(int fd, struct stat *st) {
    int64_t size_and_mtime[2];
    if (host_fstat(fd, size_and_mtime) != 0) return -1;
    memset(st, 0, sizeof(*st));
    st->st_size = size_and_mtime[0];
    st->st_mtime = size_and_mtime[1];
    return 0;
}

int pkgshelf_close(int fd) {
    return host_close(fd);
}

/* ---- 4. Entry points ---------------------------------------------------- */

/* Bump when anything the host relies on below changes shape. */
#define PKGSHELF_ABI 1
#define PKGSHELF_PATH_SIZE 4096

enum { FIELD_STR = 1, FIELD_U32 = 2, FIELD_I32 = 3, FIELD_U64 = 4 };

typedef struct {
    const char *name;
    uint32_t kind;
    uint32_t offset;
    uint32_t size;
} pkgshelf_field_t;

/* The kind is derived from the member's C type, so the table cannot drift
 * from pkg_parser.h (pkg_type_t is an unsigned 32-bit enum). */
#define MEMBER(name) (((pkg_detail_t *)0)->name)
#define FIELD(name)                                                        \
    { #name,                                                               \
      _Generic(MEMBER(name), char *: FIELD_STR, uint32_t: FIELD_U32,       \
               int32_t: FIELD_I32, uint64_t: FIELD_U64),                   \
      offsetof(pkg_detail_t, name), sizeof(MEMBER(name)) }

static const pkgshelf_field_t k_fields[] = {
    FIELD(path),
    FIELD(filename),
    FIELD(title_id),
    FIELD(title_name),
    FIELD(localized_titles),
    FIELD(default_language),
    FIELD(content_id),
    FIELD(app_version),
    FIELD(sdk_version),
    FIELD(file_size),
    FIELD(total_pkg_size),
    FIELD(icon_offset),
    FIELD(icon_size),
    FIELD(has_icon),
    FIELD(is_valid),
    FIELD(is_multipart),
    FIELD(part_index),
    FIELD(total_parts),
    FIELD(pkg_type),
    FIELD(pkg_type_str),
    FIELD(category),
    FIELD(mtime),
    FIELD(blurhash),
};

/* A new upstream member must be added to k_fields and to index.js. */
_Static_assert(sizeof(pkg_detail_t) == 3400, "pkg_detail_t changed: update k_fields");

static pkg_detail_t g_detail;
static char g_path[PKGSHELF_PATH_SIZE];

typedef struct {
    uint32_t abi;
    uint32_t detail_size;
    uint32_t field_count;
    const pkgshelf_field_t *fields;
    pkg_detail_t *detail;    /* result of pkgshelf_parse() */
    char *path;              /* host writes the NUL-terminated file path here */
    uint32_t path_size;
    const char *source_id;   /* sha256 of the sources this binary was built from */
} pkgshelf_info_t;

static const pkgshelf_info_t k_info = {
    PKGSHELF_ABI,
    sizeof(pkg_detail_t),
    sizeof(k_fields) / sizeof(k_fields[0]),
    k_fields,
    &g_detail,
    g_path,
    sizeof(g_path),
    PKGSHELF_SOURCE_ID,
};

EXPORT(pkgshelf_info) const pkgshelf_info_t *pkgshelf_info(void) {
    return &k_info;
}

/* Runs pkg_parser_parse() on the host's current file and returns its status.
 * The path only ends up in pkg_detail_t; the host never opens it. */
EXPORT(pkgshelf_parse) int pkgshelf_parse(void) {
    g_path[sizeof(g_path) - 1] = '\0';
    memset(&g_detail, 0, sizeof(g_detail));
    return pkg_parser_parse(g_path, &g_detail);
}

/* Runs pkg_parser_get_icon() on the host's current file. Returns `size`
 * bytes to release with pkgshelf_free(), or NULL on any failure. */
EXPORT(pkgshelf_icon) uint8_t *pkgshelf_icon(uint64_t offset, uint32_t size) {
    uint8_t *data = NULL;
    size_t data_size = 0;
    g_path[sizeof(g_path) - 1] = '\0';
    if (pkg_parser_get_icon(g_path, offset, size, &data, &data_size) != 0) return NULL;
    if (data_size != size) {
        free(data);
        return NULL;
    }
    return data;
}

EXPORT(pkgshelf_free) void pkgshelf_free(void *ptr) {
    free(ptr);
}

#endif /* __wasm__ */
