#!/usr/bin/env bash
# Local offline package builder for etone (Linux/macOS/WSL/Git Bash).
# Produces: Docker image tar + PostgreSQL image tar + SenseVoice model + Compose + config + install scripts.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VERSION="${ETONE_VERSION:-$(date +%Y%m%d-%H%M)}"
BASE_REGISTRY="${BASE_REGISTRY:-docker.m.daocloud.io/library}"
NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmmirror.com}"
GOPROXY="${GOPROXY:-https://goproxy.cn,direct}"
APT_MIRROR="${APT_MIRROR:-mirrors.cloud.tencent.com}"
PYPI_HOST="${PYPI_HOST:-https://pypi.tuna.tsinghua.edu.cn}"
MODEL_DIR="${MODEL_DIR:-$ROOT/server/data/models/sensevoice}"
SKIP_BUILD=0
SKIP_ARCHIVE=0

usage() {
  cat <<'EOF'
用法: bash deploy/build-offline.sh [选项]

选项:
  --version <版本>          离线包/镜像版本（默认: 当前时间 yyyyMMdd-HHmm）
  --base-registry <镜像源>  基础镜像仓库（默认: docker.m.daocloud.io/library）
  --npm-registry <地址>     npm 源（默认: https://registry.npmmirror.com）
  --goproxy <地址>          Go 模块代理（默认: https://goproxy.cn,direct）
  --apt-mirror <域名>       Debian apt 镜像（默认: mirrors.cloud.tencent.com）
  --pypi-host <地址>        sherpa-onnx 运行时 wheel 来源（默认: 清华 PyPI）
  --model-dir <目录>        SenseVoice 模型目录（默认: server/data/models/sensevoice）
  --skip-build              复用已有镜像 etone-app:<版本>，只重新生成离线包
  --skip-archive            只生成目录，不打包 .tar.gz
  -h, --help                显示帮助

也可通过同名环境变量提供默认值：ETONE_VERSION / BASE_REGISTRY / NPM_REGISTRY /
GOPROXY / APT_MIRROR / PYPI_HOST / MODEL_DIR。
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="${2:?缺少版本号}"; shift 2 ;;
    --base-registry) BASE_REGISTRY="${2:?缺少镜像源}"; shift 2 ;;
    --npm-registry) NPM_REGISTRY="${2:?缺少 npm 源}"; shift 2 ;;
    --goproxy) GOPROXY="${2:?缺少 goproxy}"; shift 2 ;;
    --apt-mirror) APT_MIRROR="${2:?缺少 apt 镜像}"; shift 2 ;;
    --pypi-host) PYPI_HOST="${2:?缺少 pypi 地址}"; shift 2 ;;
    --model-dir) MODEL_DIR="${2:?缺少模型目录}"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --skip-archive) SKIP_ARCHIVE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1" >&2; usage >&2; exit 1 ;;
  esac
done

if ! command -v docker >/dev/null 2>&1; then
  echo "未找到 docker 命令，请先安装并启动 Docker。" >&2
  exit 1
fi

download_file() {
  local url="$1" out="$2"
  mkdir -p "$(dirname "$out")"
  rm -f "$out"
  echo "下载: $url"
  if command -v curl >/dev/null 2>&1; then
    curl -fL --retry 2 --max-time 300 -o "$out" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -O "$out" "$url"
  else
    echo "需要 curl 或 wget 下载运行时文件" >&2
    exit 1
  fi
}

extract_zip_entry() {
  local zip="$1" suffix="$2" out="$3"
  mkdir -p "$(dirname "$out")"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$zip" "$suffix" "$out" <<'PY'
import sys, zipfile
zp, suffix, out = sys.argv[1], sys.argv[2], sys.argv[3]
with zipfile.ZipFile(zp) as z:
    name = next((n for n in z.namelist() if n.endswith(suffix)), None)
    if not name:
        raise SystemExit(f"entry not found: {suffix}")
    with open(out, "wb") as f:
        f.write(z.read(name))
PY
  elif command -v python >/dev/null 2>&1; then
    python - "$zip" "$suffix" "$out" <<'PY'
import sys, zipfile
zp, suffix, out = sys.argv[1], sys.argv[2], sys.argv[3]
with zipfile.ZipFile(zp) as z:
    name = next((n for n in z.namelist() if n.endswith(suffix)), None)
    if not name:
        raise SystemExit("entry not found: " + suffix)
    with open(out, "wb") as f:
        f.write(z.read(name))
PY
  elif command -v unzip >/dev/null 2>&1; then
    local entry
    entry="$(unzip -Z1 "$zip" | grep -F "$suffix" | head -n 1)"
    [ -n "$entry" ] || { echo "wheel 中找不到 $suffix" >&2; exit 1; }
    unzip -p "$zip" "$entry" > "$out"
  elif command -v bsdtar >/dev/null 2>&1; then
    local entry
    entry="$(bsdtar -tf "$zip" | grep -F "$suffix" | head -n 1)"
    [ -n "$entry" ] || { echo "wheel 中找不到 $suffix" >&2; exit 1; }
    bsdtar -xOf "$zip" "$entry" > "$out"
  else
    echo "需要 python3 / python / unzip / bsdtar 之一来解压 wheel" >&2
    exit 1
  fi
}

ensure_linux_runtime() {
  local cache="$ROOT/.build-cache/linux-runtime"
  mkdir -p "$cache/include/sherpa-onnx/c-api"
  local missing=0
  for f in sherpa-onnx-offline libonnxruntime.so libsherpa-onnx-c-api.so libsherpa-onnx-cxx-api.so include/sherpa-onnx/c-api/c-api.h; do
    if [ ! -s "$cache/$f" ]; then missing=1; fi
  done
  if [ "$missing" -eq 1 ]; then
    local bin_wheel="$cache/sherpa_onnx_bin-2.0.4-py3-none-manylinux2014_x86_64.whl"
    local core_wheel="$cache/sherpa_onnx_core-2.0.4-py3-none-manylinux2014_x86_64.whl"
    if [ ! -s "$bin_wheel" ]; then
      download_file "$PYPI_HOST/packages/5f/40/d38c70d2564bc5b272c615e4d5bb1de6b14870ec7833ea5b4cfcf3f0ae69/sherpa_onnx_bin-2.0.4-py3-none-manylinux2014_x86_64.whl" "$bin_wheel"
    fi
    if [ ! -s "$core_wheel" ]; then
      download_file "$PYPI_HOST/packages/eb/49/72fc824414b42d3f0729f9b6ed7f43c1c506b085b0f927f6217ebcbe6c02/sherpa_onnx_core-2.0.4-py3-none-manylinux2014_x86_64.whl" "$core_wheel"
    fi
    extract_zip_entry "$bin_wheel" '/bin/sherpa-onnx-offline' "$cache/sherpa-onnx-offline"
    extract_zip_entry "$core_wheel" '/lib/libonnxruntime.so' "$cache/libonnxruntime.so"
    extract_zip_entry "$core_wheel" '/lib/libsherpa-onnx-c-api.so' "$cache/libsherpa-onnx-c-api.so"
    extract_zip_entry "$core_wheel" '/lib/libsherpa-onnx-cxx-api.so' "$cache/libsherpa-onnx-cxx-api.so"
    extract_zip_entry "$core_wheel" '/include/sherpa-onnx/c-api/c-api.h' "$cache/include/sherpa-onnx/c-api/c-api.h"
  fi
  local stage="$ROOT/.docker-runtime"
  rm -rf "$stage"
  mkdir -p "$stage/include/sherpa-onnx/c-api"
  cp "$cache/sherpa-onnx-offline" "$stage/"
  cp "$cache"/*.so "$stage/"
  cp "$cache/include/sherpa-onnx/c-api/c-api.h" "$stage/include/sherpa-onnx/c-api/c-api.h"
}

model_file="$MODEL_DIR/model.int8.onnx"
tokens_file="$MODEL_DIR/tokens.txt"
if [ ! -s "$model_file" ] || [ "$(wc -c < "$model_file" 2>/dev/null || echo 0)" -lt 1000000 ]; then
  echo "未找到 SenseVoice 模型权重: $model_file（请先下载或通过 --model-dir 指定）" >&2
  exit 1
fi
if [ ! -s "$tokens_file" ]; then
  echo "未找到 SenseVoice tokens.txt: $tokens_file" >&2
  exit 1
fi

ensure_linux_runtime

if ! docker image inspect postgres:16 >/dev/null 2>&1; then
  echo "本地缺少 postgres:16，尝试从镜像源拉取..."
  docker pull "$BASE_REGISTRY/postgres:16"
  docker tag "$BASE_REGISTRY/postgres:16" postgres:16
fi
if ! docker image inspect nginx:1.27-alpine >/dev/null 2>&1; then
  echo "本地缺少 nginx:1.27-alpine，尝试从镜像源拉取..."
  docker pull "$BASE_REGISTRY/nginx:1.27-alpine"
  docker tag "$BASE_REGISTRY/nginx:1.27-alpine" nginx:1.27-alpine
fi

image="etone-app:$VERSION"
if [ "$SKIP_BUILD" -eq 0 ]; then
  build_log="$ROOT/.build-cache/docker-build-$VERSION.log"
  mkdir -p "$(dirname "$build_log")"
  echo "开始构建应用镜像 $image（日志: $build_log）..."
  docker build -f deploy/Dockerfile --progress=plain \
    --build-arg "BASE_REGISTRY=$BASE_REGISTRY" \
    --build-arg "NPM_REGISTRY=$NPM_REGISTRY" \
    --build-arg "GOPROXY=$GOPROXY" \
    --build-arg "APT_MIRROR=$APT_MIRROR" \
    -t "$image" . 2>&1 | tee "$build_log"
else
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    echo "--skip-build 指定了不存在的镜像: $image" >&2
    exit 1
  fi
fi

dist_root="$ROOT/dist"
pkg_name="etone-offline-$VERSION"
pkg="$dist_root/$pkg_name"
rm -rf "$pkg"
mkdir -p "$pkg/images" "$pkg/models/sensevoice" "$pkg/scripts" "$pkg/nginx" "$pkg/certs"

echo "导出模型权重..."
cp "$model_file" "$pkg/models/sensevoice/model.int8.onnx"
cp "$tokens_file" "$pkg/models/sensevoice/tokens.txt"

echo "复制 Compose、配置模板与安装脚本..."
sed "s/__ETONE_VERSION__/$VERSION/g" deploy/offline/docker-compose.yml.template > "$pkg/docker-compose.yml"
cp deploy/offline/env.example "$pkg/.env.example"
cp deploy/offline/install.ps1 "$pkg/install.ps1"
cp deploy/offline/install.sh "$pkg/install.sh"
chmod +x "$pkg/install.sh"
cp deploy/offline/部署说明.md "$pkg/部署说明.md"
cp deploy/nginx/etone.conf "$pkg/nginx/etone.conf"
cp deploy/nginx/certs/README.md "$pkg/certs/README.md"

echo "导出 Docker 镜像（应用镜像 + PostgreSQL 镜像 + Nginx 镜像）..."
docker save -o "$pkg/images/etone-app-$VERSION.tar" "$image"
docker save -o "$pkg/images/postgres-16.tar" postgres:16
docker save -o "$pkg/images/nginx-1.27-alpine.tar" nginx:1.27-alpine

built_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
cat > "$pkg/manifest.json" <<EOF
{
  "name": "etone-offline",
  "version": "$VERSION",
  "built_at": "$built_at",
  "image": "$image",
  "postgres": "postgres:16",
  "nginx": "nginx:1.27-alpine",
  "os": "linux/amd64",
  "sensevoice": {
    "version": "2.0.4",
    "runtime": "linux-x64-shared",
    "model": "model.int8.onnx",
    "tokens": "tokens.txt"
  },
  "compose": "docker-compose.yml",
  "env_example": ".env.example"
}
EOF

hash_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print $NF}'
  else
    echo "缺少 sha256sum / shasum / openssl" >&2
    exit 1
  fi
}

echo "生成校验文件..."
(
  cd "$pkg"
  : > checksums.sha256
  find . -type f ! -name 'checksums.sha256' | sed 's|^\./||' | LC_ALL=C sort | while IFS= read -r rel; do
    printf '%s *%s\n' "$(hash_file "$rel")" "$rel" >> checksums.sha256
  done
)

if [ "$SKIP_ARCHIVE" -eq 0 ]; then
  archive="$dist_root/$pkg_name.tar.gz"
  rm -f "$archive"
  echo "打包离线安装包: $archive ..."
  tar -czf "$archive" -C "$dist_root" "$pkg_name"
fi

pkg_size_kb="$(du -sk "$pkg" | awk '{print $1}')"
echo ""
echo "离线安装包生成完成："
echo "  目录: $pkg"
awk -v kb="$pkg_size_kb" 'BEGIN { printf "  大小: %.1f MB\n", kb/1024 }'
if [ "$SKIP_ARCHIVE" -eq 0 ]; then
  archive="$dist_root/$pkg_name.tar.gz"
  archive_kb="$(du -sk "$archive" | awk '{print $1}')"
  awk -v a="$archive" -v kb="$archive_kb" 'BEGIN { printf "  压缩包: %s (%.1f MB)\n", a, kb/1024 }'
fi
echo "  目标机器执行 install.ps1 / install.sh 即可离线加载镜像并启动。"
