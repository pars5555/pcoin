# Vendored RandomX

PCoin vendors [tevador/RandomX](https://github.com/tevador/RandomX) in-tree under `src/randomx`
rather than using a git submodule so that source tarballs, CI builds, Android/iOS cross-builds,
and independent audits always get the exact proof-of-work implementation without network fetches
or submodule drift.

| Field | Value |
|---|---|
| Upstream repository | `https://github.com/tevador/RandomX` |
| Upstream tag | `v1.2.1` |
| Upstream commit | `102f8acf90a7649ada410de5499a7ec62e49e1da` |
| Initial import commit in this repo | `aa61474cca371af5d4300fbdcd8b1b488eace4b9` |
| Upstream v1.2.1 tree hash (`aa61474:src/randomx`) | `dea116b4323bd3547287ff55fc0a402fd6b4bbe8` |
| Current tree hash (`src/randomx` excluding this file) | `e53d8895860b79371064dee1ff4fe73ad76d1de7` |

## Deliberate differences from upstream v1.2.1

`src/randomx` is **not** byte-identical to upstream `v1.2.1`. Every difference from the
`v1.2.1` tree is listed below; none changes the RandomX proof-of-work hash output on valid
inputs (all consensus-critical hashing matches upstream `v1.2.1` and its later upstream bugfixes):

1. **Large-pages Windows allocator guard (`src/randomx/src/allocator.cpp`, +14/-1):**
   Commits `37e4d6b` and `eda559c`. Refuses silent fallback or oversized allocation issues in
   PCoin's opt-in RandomX large-pages path so large-page allocation failure cleanly falls back
   through PCoin's memory gate in `src/crypto/pow_randomx.cpp`.
2. **Upstream PR #325 (`a1cccc8`):** `ISUB_R` fix for ARM/RISC-V JIT
   (`src/jit_compiler_a64.cpp`, `src/jit_compiler_rv64.cpp`, `src/tests/tests.cpp`).
3. **Upstream PR #341 (`03bccc0`):** Add `.note.GNU-stack` sections to assembly sources so
   linked binaries do not request an executable stack (`src/jit_compiler_a64_static.S`,
   `src/jit_compiler_rv64_static.S`, `src/jit_compiler_x86_static.S`).
4. **Upstream PR #365 (`8e767ae`):** Fix ARM64 light-mode JIT reading below the stack pointer
   (`src/jit_compiler_a64.cpp`, `src/jit_compiler_a64_static.S`, `.github/workflows/c-cpp.yml`).

## Verifying the diff

To inspect every line that differs from the unmodified upstream `v1.2.1` import:

```sh
git diff aa61474..HEAD -- src/randomx ':!src/randomx/VENDORED.md'
```
