#!/bin/bash
# Build bitcoind (and bitcoin-cli) for arm64-v8a Android:
#   - miner  flavour (ENABLE_CPUMINER=ON)  -> app/src/miner/jniLibs/arm64-v8a/
#   - wallet flavour (ENABLE_CPUMINER=OFF) -> app/src/wallet/jniLibs/arm64-v8a/
#
# Keeping the wallet flavour completely free of cpuminer.cpp, poolclient.cpp,
# and Stratum/miner RPC strings eliminates coin-miner RiskTool AV detections
# on the Google Play wallet app while keeping full RandomX PoW verification.
#
# THE THING THAT ALWAYS BITES: the NDK toolchain re-roots every find_* inside
# the NDK, so a dependency in our own prefix is invisible no matter what
# CMAKE_PREFIX_PATH says. CMAKE_FIND_ROOT_PATH plus all three
# CMAKE_FIND_ROOT_PATH_MODE_* set to BOTH is what actually makes it look in both
# places. CMAKE_PREFIX_PATH alone does nothing at all.
set -euo pipefail
NDK=/root/ndk-r26b
PREFIX=/root/android-prefix
SRC=${PCOIN_SRC:-$(cd "$(dirname "$0")/../.." && pwd)}
DST=/root/pcoin-android
API=24
STRIP="$NDK/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip"

# A plain copy, not a git checkout: the build tree is an artifact.
mkdir -p "$DST"
rsync -a --delete --exclude build --exclude build-miner --exclude build-wallet --exclude .git "$SRC/" "$DST/"
cd "$DST"

build_variant() {
  local name="$1"
  local cpuminer="$2"
  local bdir="build-$name"
  local outdir="$SRC/contrib/android/app/src/$name/jniLibs/arm64-v8a"

  echo "=== configuring $name (ENABLE_CPUMINER=$cpuminer) ==="
  cmake -B "$bdir" \
    -DCMAKE_TOOLCHAIN_FILE="$NDK/build/cmake/android.toolchain.cmake" \
    -DANDROID_ABI=arm64-v8a \
    -DANDROID_PLATFORM="android-$API" \
    -DANDROID_STL=c++_static \
    -DCMAKE_FIND_ROOT_PATH="$PREFIX" \
    -DCMAKE_FIND_ROOT_PATH_MODE_PACKAGE=BOTH \
    -DCMAKE_FIND_ROOT_PATH_MODE_INCLUDE=BOTH \
    -DCMAKE_FIND_ROOT_PATH_MODE_LIBRARY=BOTH \
    -DCMAKE_PREFIX_PATH="$PREFIX" \
    -DBUILD_GUI=OFF -DENABLE_WALLET=ON -DENABLE_CPUMINER="$cpuminer" \
    -DBUILD_TESTS=OFF -DBUILD_BENCH=OFF -DBUILD_FUZZ_BINARY=OFF \
    -DWITH_ZMQ=OFF -DENABLE_IPC=OFF \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_EXE_LINKER_FLAGS='-Wl,-z,max-page-size=16384' \
    >"/root/and-cm-$name.log" 2>&1 || { echo "CMAKE FAILED ($name)"; tail -30 "/root/and-cm-$name.log"; exit 1; }

  echo "=== building $name ==="
  cmake --build "$bdir" -j"$(nproc)" --target bitcoind bitcoin-cli \
    >"/root/and-build-$name.log" 2>&1 || { echo "BUILD FAILED ($name)"; grep -E "error:|Error" "/root/and-build-$name.log" | head -25; exit 1; }

  "$STRIP" "$bdir/bin/bitcoind" "$bdir/bin/bitcoin-cli"
  file "$bdir/bin/bitcoind" | sed 's/^/  /'
  ls -la "$bdir/bin/bitcoind" "$bdir/bin/bitcoin-cli"

  local sm_d sm_c
  sm_d=$(strings "$bdir/bin/bitcoind" | grep -cE 'startpoolmining|startmining|getcpuminerinfo|mining\.submit|pcminer' || true)
  sm_c=$(strings "$bdir/bin/bitcoin-cli" | grep -cE 'startpoolmining|startmining|getcpuminerinfo' || true)
  echo "  miner strings in $name: bitcoind=$sm_d bitcoin-cli=$sm_c"
  if [ "$cpuminer" = "OFF" ]; then
    if [ "$sm_d" -ne 0 ] || [ "$sm_c" -ne 0 ]; then
      echo "REFUSING: wallet build still contains miner strings!"
      strings "$bdir/bin/bitcoind" | grep -E 'startpoolmining|startmining|getcpuminerinfo|mining\.submit|pcminer' | head -20
      exit 1
    fi
  else
    if [ "$sm_d" -eq 0 ] || [ "$sm_c" -eq 0 ]; then
      echo "REFUSING: miner build is missing miner RPC strings!"
      exit 1
    fi
  fi

  mkdir -p "$outdir"
  cp "$bdir/bin/bitcoind"    "$outdir/libbitcoind.so"
  cp "$bdir/bin/bitcoin-cli" "$outdir/libbitcoincli.so"
  sha256sum "$outdir/libbitcoind.so" "$outdir/libbitcoincli.so"
}

build_variant miner  ON
build_variant wallet OFF

# Remove legacy shared jniLibs so wallet flavour can never inherit miner binaries.
rm -f "$SRC/contrib/android/app/src/main/jniLibs/arm64-v8a/libbitcoind.so" \
      "$SRC/contrib/android/app/src/main/jniLibs/arm64-v8a/libbitcoincli.so"
echo "=== ALL ANDROID BINARIES BUILT & VERIFIED ==="
