#!/bin/sh
# Builds uninstall.elf, the payload PKG Shelf sends to remove a game.
# Needs the PS5 payload SDK: https://github.com/ps5-payload-dev/sdk
#   PS5_PAYLOAD_SDK=/path/to/ps5-payload-sdk server/uninstall/build.sh
set -eu
cd "$(dirname "$0")"
: "${PS5_PAYLOAD_SDK:?set PS5_PAYLOAD_SDK to the SDK folder}"
# The libraries in PKG Manager's order for its install helper. With
# libSceAppInstUtil first, the payload hung before main() on firmware 12.20.
"$PS5_PAYLOAD_SDK/bin/prospero-clang" -Wall -Werror -O2 \
  -o uninstall.elf uninstall.c \
  -lpthread -lSceNetCtl -lSceUserService -lSceSystemService -lSceAppInstUtil -lSceNet
echo "built $(pwd)/uninstall.elf ($(wc -c < uninstall.elf) bytes)"
