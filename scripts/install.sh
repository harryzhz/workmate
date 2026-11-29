#!/usr/bin/env bash
# WorkMate one-click installer for macOS and Linux (Bash 3.2+ compatible).
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/harryzhz/workmate/main/scripts/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/harryzhz/workmate/main/scripts/install.sh | bash -s -- --dry-run
set -euo pipefail

REPO_SLUG="harryzhz/workmate"
PACKAGE_NAME="@harryzhz/workmate"
KERNEL_PACKAGE="@deepseek-ai/dsh"
KERNEL_VERSION="0.2.3-alpha.3"
MIN_NODE24_MINOR=22
MIN_NODE24_PATCH=3
MIN_NODE26_MINOR=13
MIN_NODE26_PATCH=1

WORKMATE_INSTALL_DIR="${WORKMATE_INSTALL_DIR:-$HOME/.local/share/workmate}"
WORKMATE_BIN_DIR="${WORKMATE_BIN_DIR:-$HOME/.local/bin}"
WORKMATE_HOME_DIR="${WORKMATE_HOME:-$HOME/.workmate}"
GITHUB_PROXY="${GITHUB_PROXY:-}"
TARGET_VERSION="${WORKMATE_VERSION:-latest}"
DRY_RUN="${WORKMATE_DRY_RUN:-0}"
AUTO_YES="${WORKMATE_YES:-0}"
START_PORT="${WORKMATE_PORT:-3980}"
START_HOST="${WORKMATE_HOST:-auto}"

usage() {
  cat <<'EOF'
WorkMate 一键安装脚本 (macOS / Linux)

用法:
  install.sh [选项]

选项:
  --version <latest|vX.Y.Z>  安装指定 Release 版本（默认 latest）
  --home <目录>              指定 WorkMate 数据目录（默认 ~/.workmate）
  --install-dir <目录>       指定运行安装目录（默认 ~/.local/share/workmate）
  --bin-dir <目录>           指定 workmate 命令入口目录（默认 ~/.local/bin）
  --port <端口>              提示启动端口（默认 3980）
  --host <auto|loopback|IP>  提示监听地址（默认 auto）
  --github-proxy <url>       为 GitHub Release 下载添加镜像前缀
  --dry-run                  仅检测环境并打印安装计划，不做实际修改
  -y, --yes                  非交互模式
  -h, --help                 显示此帮助
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      TARGET_VERSION="${2:?--version requires a value}"
      shift 2
      ;;
    --home)
      WORKMATE_HOME_DIR="${2:?--home requires a value}"
      shift 2
      ;;
    --install-dir)
      WORKMATE_INSTALL_DIR="${2:?--install-dir requires a value}"
      shift 2
      ;;
    --bin-dir)
      WORKMATE_BIN_DIR="${2:?--bin-dir requires a value}"
      shift 2
      ;;
    --port)
      START_PORT="${2:?--port requires a value}"
      shift 2
      ;;
    --host)
      START_HOST="${2:?--host requires a value}"
      shift 2
      ;;
    --github-proxy)
      GITHUB_PROXY="${2:?--github-proxy requires a value}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -y|--yes)
      AUTO_YES=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "未知参数: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

normalize_proxy() {
  local raw="$1"
  raw="${raw%/}"
  printf '%s' "$raw"
}

build_tarball_url() {
  local base_url
  if [ "$TARGET_VERSION" = "latest" ]; then
    base_url="https://github.com/${REPO_SLUG}/releases/latest/download/workmate.tgz"
  else
    local tag="$TARGET_VERSION"
    case "$tag" in
      v*) ;;
      *) tag="v${tag}" ;;
    esac
    base_url="https://github.com/${REPO_SLUG}/releases/download/${tag}/workmate.tgz"
  fi
  if [ -n "$GITHUB_PROXY" ]; then
    local proxy
    proxy="$(normalize_proxy "$GITHUB_PROXY")"
    printf '%s/%s' "$proxy" "$base_url"
  else
    printf '%s' "$base_url"
  fi
}

check_node() {
  if ! command -v node >/dev/null 2>&1; then
    echo "错误: 未检测到 Node.js，请先安装 Node.js >= 24.${MIN_NODE24_MINOR}.${MIN_NODE24_PATCH}（24.x）或 >= 26.${MIN_NODE26_MINOR}.${MIN_NODE26_PATCH}" >&2
    exit 1
  fi
  local raw major minor patch supported=0
  raw="$(node -v | sed 's/^v//')"
  major="${raw%%.*}"
  minor="$(printf '%s' "$raw" | cut -d. -f2)"
  patch="$(printf '%s' "$raw" | cut -d. -f3 | sed 's/[^0-9].*$//')"
  patch="${patch:-0}"
  if [ "$major" -eq 24 ]; then
    if [ "$minor" -gt "$MIN_NODE24_MINOR" ] || { [ "$minor" -eq "$MIN_NODE24_MINOR" ] && [ "$patch" -ge "$MIN_NODE24_PATCH" ]; }; then
      supported=1
    fi
  elif [ "$major" -eq 26 ]; then
    if [ "$minor" -gt "$MIN_NODE26_MINOR" ] || { [ "$minor" -eq "$MIN_NODE26_MINOR" ] && [ "$patch" -ge "$MIN_NODE26_PATCH" ]; }; then
      supported=1
    fi
  elif [ "$major" -gt 26 ]; then
    supported=1
  fi
  if [ "$supported" -ne 1 ]; then
    echo "错误: 当前 Node.js 版本为 v${raw}，需要 Node.js >= 24.${MIN_NODE24_MINOR}.${MIN_NODE24_PATCH}（24.x）或 >= 26.${MIN_NODE26_MINOR}.${MIN_NODE26_PATCH}" >&2
    exit 1
  fi
  printf '%s' "$raw"
}

TARBALL_URL="$(build_tarball_url)"

echo "==> WorkMate 安装计划"
echo "  包名     : ${PACKAGE_NAME} (${TARGET_VERSION})"
echo "  下载地址 : ${TARBALL_URL}"
echo "  内核依赖 : ${KERNEL_PACKAGE}@${KERNEL_VERSION}"
echo "  安装目录 : ${WORKMATE_INSTALL_DIR}"
echo "  命令入口 : ${WORKMATE_BIN_DIR}/workmate"
echo "  数据目录 : ${WORKMATE_HOME_DIR}"

if [ "$DRY_RUN" = "1" ]; then
  echo "[dry-run] 环境与安装计划校验通过，未执行实际写入。"
  exit 0
fi

NODE_VER="$(check_node)"
echo "✓ Node.js v${NODE_VER}"

if ! command -v npm >/dev/null 2>&1; then
  echo "错误: 未检测到 npm，请确认 Node.js 安装完整。" >&2
  exit 1
fi

mkdir -p "$WORKMATE_INSTALL_DIR" "$WORKMATE_BIN_DIR" "$WORKMATE_HOME_DIR"

if [ ! -f "${WORKMATE_INSTALL_DIR}/package.json" ]; then
  cat > "${WORKMATE_INSTALL_DIR}/package.json" <<'JSON'
{
  "name": "workmate-runtime-host",
  "private": true,
  "type": "module"
}
JSON
fi

echo "==> 正在安装 WorkMate 与运行内核..."
npm --prefix "$WORKMATE_INSTALL_DIR" install --no-audit --no-fund \
  "${KERNEL_PACKAGE}@${KERNEL_VERSION}" \
  "$TARBALL_URL"

LAUNCHER="${WORKMATE_BIN_DIR}/workmate"
NODE_BIN="$(command -v node)"
cat > "$LAUNCHER" <<EOF
#!/bin/sh
export WORKMATE_HOME="\${WORKMATE_HOME:-${WORKMATE_HOME_DIR}}"
exec "${NODE_BIN}" "${WORKMATE_INSTALL_DIR}/node_modules/@harryzhz/workmate/dist/workmate.mjs" "\$@"
EOF
chmod 755 "$LAUNCHER"

echo ""
echo "✓ WorkMate 安装完成！"
echo "  启动服务（后台常驻）: workmate start -d --port ${START_PORT} --host ${START_HOST}"
echo "  查看状态与登录链接  : workmate status --show-token"
echo "  停止服务            : workmate stop"
echo "  从旧 DSH 迁移数据   : workmate migrate --from ~/.dsh"
case ":${PATH}:" in
  *":${WORKMATE_BIN_DIR}:"*) ;;
  *)
    echo ""
    echo "提示: 请将 ${WORKMATE_BIN_DIR} 加入 PATH，例如："
    echo "  export PATH=\"${WORKMATE_BIN_DIR}:\$PATH\""
    ;;
esac
