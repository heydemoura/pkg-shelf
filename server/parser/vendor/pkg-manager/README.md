# PKG Manager parser (vendored)

- Upstream: https://github.com/itsPLK/ps5-pkg-manager
- Version: v1.5.1
- Commit: `914311f945d14a555e1c09635346bb069c3368e8`
- License: GPL-3.0 (`LICENSE`)

The files below are byte-for-byte copies from that commit. They are unmodified and must stay
that way: `npm test` checks every sha256 in this table.

| File | Upstream path | sha256 |
| --- | --- | --- |
| `pkg_parser.c` | `src/pkg_parser.c` | `51a8b008d958c1bbde8d4d20b589ab1d3ee8c49323d8d4148dce2b896ffc4f0d` |
| `pkg_parser.h` | `include/pkg_parser.h` | `a64d3a653d03a79c797b7ce36e5913ac646fbea80b416a60a79c5cfc612f91cf` |
| `multipart.h` | `include/multipart.h` | `1f7962576fd54ec86fe90b8d330170a3f3cf63ae2f56cebd5aca636a7f25e288` |
| `smb_client.h` | `include/smb_client.h` | `91081cdcaf9245f9fcb56d9b0f2a4d11f24b978da3bf2cb9e93a8a6bff7aae4a` |
| `LICENSE` | `LICENSE` | `3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986` |
| `../../../../test/fixtures/parser/pkg-manager/test_fixture.h` | `tests/test_fixture.h` | `68e6fbdf2aad12619e8f325de3be6712ac39b4762b66d5d03b651e75a8a45c59` |

`test_fixture.h` is upstream's synthetic package builder. Only the tests use it, to feed the
parser the same fixtures upstream's own test suite does.

Everything else the parser needs is in `../../bridge.c`: SMB entry points that fail closed, the
file I/O shims, the WebAssembly exports, and `multipart_is_valid_header()`, which is copied from
upstream `src/multipart.c` (lines 23-42 at the same commit). `../../build.sh` compiles the two
into `../../pkg_parser.wasm`.

To move to a newer upstream commit: replace the files, update this table and the commit and
version above and in `UPSTREAM` (`../../index.js`), then run `npm run build:parser` and
`npm test`.
