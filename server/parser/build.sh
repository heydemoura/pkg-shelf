#!/usr/bin/env bash
# Builds server/parser/pkg_parser.wasm: PKG Manager's unmodified pkg_parser.c
# (vendor/pkg-manager) plus bridge.c, as a wasm32-wasip1 reactor.
#
#   bash server/parser/build.sh           rebuild the committed artifact
#   bash server/parser/build.sh --check   rebuild elsewhere and compare with it
#
# Needs clang and wasm-ld (override with CLANG / WASM_LD), node, and for the
# first run curl + tar: the pinned wasi-sdk sysroot is downloaded once into
# .cache/ (override with PKGSHELF_CACHE). The committed artifact was built
# with clang/LLD 19.1.7; other versions give an equivalent but different file.
set -euo pipefail

WASI_SDK_URL=https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-25
SYSROOT=wasi-sysroot-25.0
SYSROOT_SHA256=d09c62c18efcddffe4b2fdd8c5830109cc8e36130cdbc9acdc0bd1b204c942bb
BUILTINS=libclang_rt.builtins-wasm32-wasi-25.0
BUILTINS_SHA256=13aca55665321200b9659b292615adf5110ace9e891ab94511badd970553ca18
TRIPLE=wasm32-wasip1
REFERENCE_LLVM=19.1.7

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"
vendor="$here/vendor/pkg-manager"
artifact="$here/pkg_parser.wasm"
cache="${PKGSHELF_CACHE:-$root/.cache}/wasi-sdk-25.0"
CLANG="${CLANG:-clang}"
WASM_LD="${WASM_LD:-wasm-ld}"

die() { echo "build.sh: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "$1 not found${2:+ ($2)}"; }
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi | cut -d' ' -f1
}

need "$CLANG" "install clang with the WebAssembly target, or set CLANG"
need "$WASM_LD" "install lld, or set WASM_LD"
need node

build="$(mktemp -d "${TMPDIR:-/tmp}/pkgshelf-parser.XXXXXX")"
trap 'rm -rf "$build"' EXIT

# Downloads one pinned wasi-sdk tarball and keeps only the listed members.
fetch() {
  local name="$1" sum="$2"
  shift 2
  [ -f "$cache/$name.ok" ] && return
  need curl
  need tar
  echo "Downloading $name.tar.gz"
  curl -fsSL --retry 3 -o "$build/$name.tar.gz" "$WASI_SDK_URL/$name.tar.gz" ||
    die "could not download $WASI_SDK_URL/$name.tar.gz"
  [ "$(sha256 "$build/$name.tar.gz")" = "$sum" ] || die "$name.tar.gz: sha256 mismatch"
  rm -rf "${cache:?}/$name"
  mkdir -p "$cache"
  tar -xzf "$build/$name.tar.gz" -C "$cache" --exclude='*/c++' "$@"
  rm -f "$build/$name.tar.gz"
  touch "$cache/$name.ok"
}

fetch "$SYSROOT" "$SYSROOT_SHA256" \
  "$SYSROOT/include/$TRIPLE" \
  "$SYSROOT/lib/$TRIPLE/crt1-reactor.o" \
  "$SYSROOT/lib/$TRIPLE/libc.a" \
  "$SYSROOT/lib/$TRIPLE/libc-printscan-long-double.a"
fetch "$BUILTINS" "$BUILTINS_SHA256" "$BUILTINS/libclang_rt.builtins-wasm32.a"

# Ties the binary to its sources; test/parser.test.mjs recomputes this.
source_id="$(cat "$vendor/pkg_parser.c" "$vendor/pkg_parser.h" "$vendor/multipart.h" \
  "$vendor/smb_client.h" "$here/bridge.c" "$here/build.sh" | sha256)"

cflags=(--target="$TRIPLE" --sysroot="$cache/$SYSROOT" -std=gnu17 -O2 -Wall -Wextra
  -fvisibility=hidden -ffile-prefix-map="$root"=. -I "$vendor")

# The parser's file I/O goes to bridge.c instead of libc, and from there to
# the host; everything else in the vendored file is compiled untouched.
"$CLANG" "${cflags[@]}" \
  -Dopen=pkgshelf_open -Dpread=pkgshelf_pread -Dfstat=pkgshelf_fstat -Dclose=pkgshelf_close \
  -c "$vendor/pkg_parser.c" -o "$build/pkg_parser.o"
"$CLANG" "${cflags[@]}" -Werror -DPKGSHELF_SOURCE_ID="\"$source_id\"" \
  -c "$here/bridge.c" -o "$build/bridge.o"

# The long-double printf/scanf variant is the one libc flavour that does not
# pull in stdio's stderr, which keeps the module free of WASI imports.
lib="$cache/$SYSROOT/lib/$TRIPLE"
"$WASM_LD" -m wasm32 --entry=_initialize --stack-first -z stack-size=262144 \
  --max-memory=67108864 --strip-debug \
  "$lib/crt1-reactor.o" "$build/pkg_parser.o" "$build/bridge.o" \
  -L "$lib" -lc-printscan-long-double -lc "$cache/$BUILTINS/libclang_rt.builtins-wasm32.a" \
  -o "$build/pkg_parser.wasm"

clang_version="$("$CLANG" --version | sed -n 1p)"
echo "clang:    $clang_version"
echo "wasm-ld:  $("$WASM_LD" --version | sed -n 1p)"
echo "sysroot:  $SYSROOT ($TRIPLE)"
echo "sources:  $source_id"
[[ "$clang_version" == *"version $REFERENCE_LLVM"* ]] ||
  echo "note: the committed artifact was built with LLVM $REFERENCE_LLVM; expect a different sha256"

built="$(sha256 "$build/pkg_parser.wasm")"
if [ "${1:-}" = "--check" ]; then
  [ -f "$artifact" ] || die "$artifact does not exist"
  [ "$built" = "$(sha256 "$artifact")" ] ||
    die "pkg_parser.wasm differs from a fresh build (fresh sha256 $built)"
  echo "pkg_parser.wasm matches a fresh build (sha256 $built)"
  exit 0
fi

cp "$build/pkg_parser.wasm" "$artifact.tmp"
chmod 644 "$artifact.tmp"
mv "$artifact.tmp" "$artifact"
# Instantiating runs the same import/ABI checks the server does at startup.
(cd "$here" && node --input-type=module -e \
  "const { createSyncPkgParser } = await import('./index.js'); createSyncPkgParser();") ||
  die "the new pkg_parser.wasm does not load"
echo "pkg_parser.wasm  $(wc -c < "$artifact" | tr -d ' ') bytes  sha256 $built"
