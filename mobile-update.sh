#!/usr/bin/env bash
# =============================================================================
#  Netease Music Companion Native - 手机 / Termux 一键安装、更新、纠错脚本
#
#  一行命令（在 Termux 里粘贴回车即可，不需要 git pull，不需要 chmod）：
#    curl -fsSL https://raw.githubusercontent.com/2835273107/SillyTavern-Netease-Music-Companion-Native/main/mobile-update.sh | bash
#
#  只检查不改动（纠错体检）：
#    curl -fsSL https://raw.githubusercontent.com/2835273107/SillyTavern-Netease-Music-Companion-Native/main/mobile-update.sh | bash -s -- --doctor
#
#  其他参数：
#    --st <路径>        手动指定酒馆目录（自动找不到时用）
#    --ref <版本>       安装指定版本，例如 --ref v2.0.6（默认 main 最新版）
#    --mirror <前缀>    GitHub 下不动时使用的加速前缀，例如 --mirror https://你的加速域名/
#    --source <目录>    使用本地已下载好的插件源码（不联网）
#    --yes              遇到需要选择的地方自动选第一个
#
#  它会做的事：
#    1. 自动找到你的酒馆目录
#    2. 找出所有装过的本插件副本（包括酒馆「安装扩展」装的、旧脚本装的、装错位置的）
#    3. 备份你的账号配置 config.json，把重复/装错的副本移到备份文件夹（不会直接删）
#    4. 直接下载最新版压缩包覆盖安装（不依赖 git pull，所以不会再“更新不动”）
#    5. 自动打开 config.yaml 里的 enableServerPlugins，并校验安装结果
# =============================================================================

set -uo pipefail

REPO="2835273107/SillyTavern-Netease-Music-Companion-Native"
PLUGIN_DIR_NAME="netease-music-companion-native"
DISPLAY_NAME="Netease Music Companion Native"
BACKEND_PKG_NAME="sillytavern-netease-music-companion-native"
WORKSPACE_PKG_NAME="sillytavern-netease-music-companion-native-workspace"

MODE="install"
ST_DIR="${ST_DIR:-}"
REF="main"
MIRROR="${NMC_MIRROR:-}"
LOCAL_SOURCE=""
ASSUME_YES=0

while [ $# -gt 0 ]; do
    case "$1" in
        --doctor|--check|doctor|check) MODE="doctor" ;;
        --st) shift; ST_DIR="${1:-}" ;;
        --ref) shift; REF="${1:-main}" ;;
        --mirror) shift; MIRROR="${1:-}" ;;
        --source) shift; LOCAL_SOURCE="${1:-}" ;;
        --yes|-y) ASSUME_YES=1 ;;
        -h|--help)
            sed -n '2,30p' "$0" 2>/dev/null || true
            exit 0
            ;;
        *)
            # 兼容旧用法：直接把酒馆路径当第一个参数
            if [ -d "$1" ]; then ST_DIR="$1"; else echo "未知参数：$1（用 --help 查看用法）"; exit 1; fi
            ;;
    esac
    shift
done

# ----------------------------------------------------------------------------- 输出工具
if [ -t 1 ]; then
    C_RED=$'\033[31m'; C_GRN=$'\033[32m'; C_YEL=$'\033[33m'; C_BLU=$'\033[36m'; C_DIM=$'\033[2m'; C_RST=$'\033[0m'
else
    C_RED=""; C_GRN=""; C_YEL=""; C_BLU=""; C_DIM=""; C_RST=""
fi
ISSUES=0
WARNINGS=0
step()  { printf '\n%s==> %s%s\n' "$C_BLU" "$*" "$C_RST"; }
ok()    { printf '  %s[好]%s %s\n' "$C_GRN" "$C_RST" "$*"; }
info()  { printf '  %s- %s%s\n' "$C_DIM" "$*" "$C_RST"; }
warn()  { WARNINGS=$((WARNINGS + 1)); printf '  %s[注意]%s %s\n' "$C_YEL" "$C_RST" "$*"; }
bad()   { ISSUES=$((ISSUES + 1)); printf '  %s[问题]%s %s\n' "$C_RED" "$C_RST" "$*"; }
fix()   { printf '         %s怎么办：%s%s\n' "$C_YEL" "$*" "$C_RST"; }
die()   { printf '\n%s[失败] %s%s\n' "$C_RED" "$*" "$C_RST"; [ -n "${2:-}" ] && printf '%s怎么办：%s%s\n' "$C_YEL" "$2" "$C_RST"; exit 1; }
has()   { command -v "$1" >/dev/null 2>&1; }

ask_choice() {
    # ask_choice <提示> <选项个数>  -> 输出选中的序号（从 1 开始）
    local prompt="$1" count="$2" answer=""
    if [ "$ASSUME_YES" = "1" ] || [ "$count" -le 1 ]; then echo 1; return; fi
    if { : < /dev/tty; } 2>/dev/null; then
        printf '%s' "$prompt" > /dev/tty 2>/dev/null
        read -r answer < /dev/tty 2>/dev/null || answer=""
    fi
    case "$answer" in ''|*[!0-9]*) answer=1 ;; esac
    if [ "$answer" -lt 1 ] || [ "$answer" -gt "$count" ]; then answer=1; fi
    echo "$answer"
}

json_field() {
    # json_field <文件> <字段>
    local file="$1" field="$2"
    [ -f "$file" ] || { echo ""; return; }
    if has node; then
        node -e 'try{const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))[process.argv[2]];process.stdout.write(v==null?"":String(v))}catch(e){}' "$file" "$field" 2>/dev/null
    else
        sed -n "s/.*\"$field\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$file" | head -n 1
    fi
}

is_termux() { [ -n "${TERMUX_VERSION:-}" ] || case "${PREFIX:-}" in *com.termux*) true ;; *) false ;; esac; }
is_shared_storage() { case "$1" in /sdcard*|/storage/*|*/storage/shared*|/mnt/sdcard*) true ;; *) false ;; esac; }

TIMESTAMP="$(date +%Y%m%d-%H%M%S)"

printf '%s网易云伴听 Native · 手机安装/更新/纠错脚本%s（模式：%s）\n' "$C_BLU" "$C_RST" "$([ "$MODE" = doctor ] && echo '只体检不改动' || echo '安装/更新')"

# ----------------------------------------------------------------------------- 1. 环境
step "1/7 检查手机环境"
if is_termux; then ok "检测到 Termux"; else info "不是 Termux 环境（电脑/服务器也可以用这个脚本）"; fi

MISSING_PKGS=""
has curl || has wget || MISSING_PKGS="$MISSING_PKGS curl"
has tar || MISSING_PKGS="$MISSING_PKGS tar"
has node || MISSING_PKGS="$MISSING_PKGS nodejs"
has npm || { has node && MISSING_PKGS="$MISSING_PKGS nodejs"; }
MISSING_PKGS="$(echo "$MISSING_PKGS" | tr ' ' '\n' | sort -u | tr '\n' ' ' | sed 's/^ *//;s/ *$//')"

if [ -n "$MISSING_PKGS" ]; then
    if [ "$MODE" = "install" ] && is_termux && has pkg; then
        warn "缺少工具：$MISSING_PKGS，正在自动安装……"
        pkg install -y $MISSING_PKGS || die "自动安装 $MISSING_PKGS 失败" "先运行 pkg update，再重新运行本脚本"
    else
        bad "缺少工具：$MISSING_PKGS"
        fix "Termux 里运行：pkg install -y $MISSING_PKGS"
    fi
fi

if has node; then
    NODE_VER="$(node -v 2>/dev/null | sed 's/^v//')"
    NODE_MAJOR="${NODE_VER%%.*}"
    if [ -n "$NODE_MAJOR" ] && [ "$NODE_MAJOR" -ge 20 ] 2>/dev/null; then
        ok "Node.js v$NODE_VER"
    else
        bad "Node.js 版本太旧（v$NODE_VER），本插件需要 20 以上"
        fix "Termux 里运行：pkg upgrade nodejs"
    fi
fi

# ----------------------------------------------------------------------------- 2. 找酒馆
step "2/7 寻找酒馆（SillyTavern）目录"

is_st_root() { [ -f "$1/server.js" ] && [ -d "$1/public/scripts/extensions" ]; }

CANDIDATES=()
add_candidate() {
    local d="$1" existing
    [ -n "$d" ] && [ -d "$d" ] || return 0
    d="$(cd "$d" 2>/dev/null && pwd -P)" || return 0
    is_st_root "$d" || return 0
    for existing in "${CANDIDATES[@]:-}"; do
        [ -n "$existing" ] || continue
        { [ "$existing" = "$d" ] || [ "$existing" -ef "$d" ]; } && return 0
    done
    CANDIDATES+=("$d")
}

if [ -n "$ST_DIR" ]; then
    is_st_root "$ST_DIR" || die "你指定的 $ST_DIR 不是酒馆目录（里面没有 server.js 或 public/scripts/extensions）" "确认路径，例如 --st \"\$HOME/SillyTavern\""
    add_candidate "$ST_DIR"
else
    for d in "$HOME/SillyTavern" "$HOME/sillytavern" "$HOME/SillyTavern-release" "$HOME/SillyTavern-staging" \
             "$HOME"/SillyTavern* "$HOME"/*/SillyTavern "$PWD" "$PWD/.." \
             "$HOME/storage/shared/SillyTavern" /sdcard/SillyTavern /storage/emulated/0/SillyTavern; do
        add_candidate "$d"
    done
    if [ "${#CANDIDATES[@]}" -eq 0 ]; then
        info "常见位置没找到，正在更深地搜索（可能要几秒）……"
        while IFS= read -r f; do add_candidate "$(dirname "$f")"; done < <(find "$HOME" -maxdepth 4 -name server.js -path '*avern*' 2>/dev/null)
    fi
fi

if [ "${#CANDIDATES[@]}" -eq 0 ]; then
    die "没有找到酒馆目录" "手动指定：curl -fsSL https://raw.githubusercontent.com/$REPO/main/mobile-update.sh | bash -s -- --st \"/你的/SillyTavern\""
fi

if [ "${#CANDIDATES[@]}" -gt 1 ]; then
    warn "找到了 ${#CANDIDATES[@]} 个酒馆目录："
    i=1
    for d in "${CANDIDATES[@]}"; do
        mark=""
        [ -d "$d/plugins/$PLUGIN_DIR_NAME" ] && mark="（装过本插件）"
        printf '     %d) %s %s\n' "$i" "$d" "$mark"
        i=$((i + 1))
    done
    pick="$(ask_choice "  输入要更新的序号后回车 [默认 1]：" "${#CANDIDATES[@]}")"
    ST_ROOT="${CANDIDATES[$((pick - 1))]}"
else
    ST_ROOT="${CANDIDATES[0]}"
fi
ok "酒馆目录：$ST_ROOT"

ST_VERSION="$(json_field "$ST_ROOT/package.json" version)"
[ -n "$ST_VERSION" ] && info "酒馆版本：$ST_VERSION"

CONFIG_YAML="$ST_ROOT/config.yaml"
DATA_ROOT="$ST_ROOT/data"
if [ -f "$CONFIG_YAML" ]; then
    dr="$(sed -n 's/^dataRoot:[[:space:]]*//p' "$CONFIG_YAML" | head -n 1 | tr -d '"'"'"'\r')"
    if [ -n "$dr" ]; then
        case "$dr" in /*) DATA_ROOT="$dr" ;; *) DATA_ROOT="$ST_ROOT/${dr#./}" ;; esac
    fi
fi

if is_shared_storage "$ST_ROOT"; then
    warn "酒馆放在手机共享存储（$ST_ROOT）里，这里不支持符号链接和权限，容易装不上依赖"
    fix "建议把酒馆放到 Termux 自己的目录（\$HOME/SillyTavern）里运行"
fi
if [ ! -w "$ST_ROOT" ]; then
    bad "当前用户没有写入酒馆目录的权限：$ST_ROOT"
    fix "用启动酒馆的同一个 Termux 运行本脚本；如果是共享存储先运行 termux-setup-storage"
fi

FRONTEND_PARENT="$ST_ROOT/public/scripts/extensions/third-party"
FRONTEND_TARGET="$FRONTEND_PARENT/$PLUGIN_DIR_NAME"
PLUGINS_DIR="$ST_ROOT/plugins"
BACKEND_TARGET="$PLUGINS_DIR/$PLUGIN_DIR_NAME"

# ----------------------------------------------------------------------------- 3. 找副本
step "3/7 查找已经装过的插件副本"

is_our_frontend() {
    local m="$1/manifest.json"
    [ -f "$m" ] || return 1
    grep -q "\"display_name\"[[:space:]]*:[[:space:]]*\"$DISPLAY_NAME\"" "$m" 2>/dev/null && return 0
    grep -q "SillyTavern-Netease-Music-Companion-Native" "$m" 2>/dev/null && return 0
    return 1
}

FRONTEND_COPIES=()
for d in "$FRONTEND_PARENT"/* "$DATA_ROOT"/*/extensions/*; do
    [ -d "$d" ] || continue
    is_our_frontend "$d" && FRONTEND_COPIES+=("$d")
done

BACKEND_COPIES=()
WRONG_BACKENDS=()
if [ -d "$PLUGINS_DIR" ]; then
    for d in "$PLUGINS_DIR"/*; do
        [ -d "$d" ] && [ -f "$d/package.json" ] || continue
        name="$(json_field "$d/package.json" name)"
        if [ "$name" = "$BACKEND_PKG_NAME" ]; then
            BACKEND_COPIES+=("$d")
        elif [ "$name" = "$WORKSPACE_PKG_NAME" ]; then
            WRONG_BACKENDS+=("$d")
        fi
    done
fi

if [ "${#FRONTEND_COPIES[@]}" -eq 0 ]; then
    info "前端：还没装过"
else
    for d in "${FRONTEND_COPIES[@]}"; do
        v="$(json_field "$d/manifest.json" version)"
        tag=""
        [ -d "$d/.git" ] && tag="（酒馆「安装扩展」装的 git 副本）"
        if [ "$d" = "$FRONTEND_TARGET" ]; then info "前端 v${v:-?}：$d"; else info "前端 v${v:-?}：$d $tag"; fi
    done
fi
if [ "${#BACKEND_COPIES[@]}" -eq 0 ]; then
    info "后端：还没装过"
else
    for d in "${BACKEND_COPIES[@]}"; do info "后端 v$(json_field "$d/package.json" version)：$d"; done
fi

DUP_FRONTENDS=()
for d in "${FRONTEND_COPIES[@]:-}"; do [ -n "$d" ] && [ "$d" != "$FRONTEND_TARGET" ] && DUP_FRONTENDS+=("$d"); done
DUP_BACKENDS=()
for d in "${BACKEND_COPIES[@]:-}"; do [ -n "$d" ] && [ "$d" != "$BACKEND_TARGET" ] && DUP_BACKENDS+=("$d"); done

if [ "${#DUP_FRONTENDS[@]}" -gt 0 ]; then
    bad "发现 ${#DUP_FRONTENDS[@]} 个多余的前端副本——这就是“怎么更新都没变化”的常见原因：酒馆会同时加载它们，旧的那份一直在生效"
    for d in "${DUP_FRONTENDS[@]}"; do info "多余：$d"; done
    fix "运行安装模式，脚本会把它们移进备份文件夹，只保留一份"
fi
if [ "${#DUP_BACKENDS[@]}" -gt 0 ]; then
    bad "发现 ${#DUP_BACKENDS[@]} 个多余的后端副本（同一个插件 ID 装了两次，酒馆会拒绝加载其中一个）"
    for d in "${DUP_BACKENDS[@]}"; do info "多余：$d"; done
fi
if [ "${#WRONG_BACKENDS[@]}" -gt 0 ]; then
    bad "发现把整个仓库直接克隆进了 plugins 文件夹（这样后端会加载失败）"
    for d in "${WRONG_BACKENDS[@]}"; do info "装错位置：$d"; done
fi

# 旧 README 教的 chmod + git pull 更新方式的问题
for d in "$HOME/SillyTavern-Netease-Music-Companion-Native" "$ST_ROOT/../SillyTavern-Netease-Music-Companion-Native"; do
    if [ -d "$d/.git" ] && has git; then
        if [ -n "$(git -C "$d" status --porcelain 2>/dev/null)" ]; then
            warn "旧的下载目录 $d 有本地改动（常见于 chmod +x install.sh），所以 git pull 会拒绝更新"
            fix "不用管它了，以后直接用本脚本更新即可（本脚本不依赖 git pull）"
        fi
        break
    fi
done

# ----------------------------------------------------------------------------- 4. 配置检查
step "4/7 检查酒馆配置"
if [ ! -f "$CONFIG_YAML" ]; then
    bad "没有 config.yaml（酒馆还没完整启动过一次）"
    fix "先启动一次酒馆（cd \"$ST_ROOT\" && node server.js），等它生成 config.yaml 后关掉再运行本脚本"
    SERVER_PLUGINS_OK=0
elif grep -Eq '^enableServerPlugins:[[:space:]]*true' "$CONFIG_YAML"; then
    ok "enableServerPlugins: true（后端插件已允许加载）"
    SERVER_PLUGINS_OK=1
else
    bad "config.yaml 里 enableServerPlugins 没有打开，插件后端不会加载（搜歌、登录全部失败）"
    fix "运行安装模式会自动改成 true"
    SERVER_PLUGINS_OK=0
fi

if [ -f "$BACKEND_TARGET/config.json" ]; then
    ok "账号配置 config.json 存在（更新会保留）"
else
    found_cfg=""
    for d in "${DUP_BACKENDS[@]:-}"; do [ -n "$d" ] && [ -f "$d/config.json" ] && found_cfg="$d/config.json" && break; done
    if [ -n "$found_cfg" ]; then
        warn "正式位置没有 config.json，但在多余副本里找到了：$found_cfg（安装时会自动搬过来）"
    else
        info "还没有 config.json（第一次安装会自动创建，之后在插件里扫码登录）"
    fi
fi

if [ -f "$BACKEND_TARGET/netease-api-runtime/node_modules/NeteaseCloudMusicApi/app.js" ]; then
    ok "内置网易云 API 依赖已安装"
else
    if [ -d "$BACKEND_TARGET" ]; then
        bad "内置网易云 API 依赖缺失（会导致 502 / 搜不到歌）"
        fix "运行安装模式会自动重新安装"
    fi
fi

ST_RUNNING=0
if has pgrep && pgrep -f "node.*server.js" >/dev/null 2>&1; then
    ST_RUNNING=1
    info "酒馆正在运行中"
fi

# ----------------------------------------------------------------------------- doctor 结束
if [ "$MODE" = "doctor" ]; then
    step "体检结果"
    if [ "$ISSUES" -eq 0 ]; then
        ok "没有发现问题（注意事项 $WARNINGS 条）。如果界面还是旧的：重启酒馆后，清一下手机浏览器的缓存再打开"
    else
        printf '  %s发现 %d 个问题、%d 条注意事项。%s\n' "$C_RED" "$ISSUES" "$WARNINGS" "$C_RST"
        printf '  直接运行下面这条就能自动修好：\n\n    curl -fsSL https://raw.githubusercontent.com/%s/main/mobile-update.sh | bash\n\n' "$REPO"
    fi
    exit 0
fi

[ "$ISSUES" -gt 0 ] && info "上面的问题会在接下来的步骤里自动修复"
[ -w "$ST_ROOT" ] || die "没有写入权限：$ST_ROOT" "用启动酒馆的同一个 Termux 运行本脚本"
has node && has npm || die "缺少 Node.js / npm" "Termux 里运行：pkg install -y nodejs"

# ----------------------------------------------------------------------------- 5. 下载
step "5/7 下载最新版插件"
WORK_DIR="$(mktemp -d 2>/dev/null || echo "$HOME/.nmc-update-$TIMESTAMP")"
mkdir -p "$WORK_DIR"
cleanup() { rm -rf "$WORK_DIR" 2>/dev/null || true; }
trap cleanup EXIT

fetch() {
    # fetch <url> <输出文件>
    if has curl; then
        curl -fL --retry 2 --connect-timeout 15 --max-time 300 -s -S -o "$2" "$1"
    else
        wget -q -T 30 -t 2 -O "$2" "$1"
    fi
}

SRC=""
if [ -n "$LOCAL_SOURCE" ]; then
    [ -f "$LOCAL_SOURCE/manifest.json" ] || die "--source 指定的目录里没有 manifest.json：$LOCAL_SOURCE"
    SRC="$(cd "$LOCAL_SOURCE" && pwd -P)"
    ok "使用本地源码：$SRC"
else
    case "$REF" in
        main|master) REF_PATH="refs/heads/$REF" ;;
        v[0-9]*)     REF_PATH="refs/tags/$REF" ;;
        *)           REF_PATH="$REF" ;;
    esac
    URLS=()
    [ -n "$MIRROR" ] && URLS+=("${MIRROR%/}/https://github.com/$REPO/archive/$REF_PATH.tar.gz")
    URLS+=("https://codeload.github.com/$REPO/tar.gz/$REF_PATH")
    URLS+=("https://github.com/$REPO/archive/$REF_PATH.tar.gz")

    for url in "${URLS[@]}"; do
        info "尝试：$url"
        rm -rf "$WORK_DIR/x" "$WORK_DIR/src.tgz"
        mkdir -p "$WORK_DIR/x"
        if fetch "$url" "$WORK_DIR/src.tgz" && tar -xzf "$WORK_DIR/src.tgz" -C "$WORK_DIR/x" 2>/dev/null; then
            cand="$(find "$WORK_DIR/x" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
            if [ -n "$cand" ] && [ -f "$cand/manifest.json" ]; then SRC="$cand"; break; fi
        fi
        warn "这个地址下载失败，换下一个"
    done

    if [ -z "$SRC" ] && has git; then
        info "压缩包都下不动，改用 git clone 再试一次"
        branch_arg=()
        [ "$REF" != "main" ] && branch_arg=(--branch "$REF")
        if git clone --depth 1 "${branch_arg[@]}" "https://github.com/$REPO.git" "$WORK_DIR/git" >/dev/null 2>&1; then
            SRC="$WORK_DIR/git"
        fi
    fi
    [ -n "$SRC" ] || die "下载失败：连不上 GitHub" "换个网络 / 开加速器后重试；或加上 --mirror 你的GitHub加速前缀"
fi

for f in manifest.json index.js plugin/index.js plugin/together-bridge.js plugin/package.json plugin/config.example.json plugin/netease-api-runtime/package.json; do
    [ -f "$SRC/$f" ] || die "下载的文件不完整，缺少 $f" "网络不稳定导致的，重新运行一次本脚本"
done
node --check "$SRC/index.js" >/dev/null 2>&1 || die "下载的前端文件损坏（语法检查没通过）" "重新运行一次本脚本"
node --check "$SRC/plugin/index.js" >/dev/null 2>&1 || die "下载的后端文件损坏（语法检查没通过）" "重新运行一次本脚本"
NEW_VERSION="$(json_field "$SRC/manifest.json" version)"
ok "已下载 v$NEW_VERSION 并校验通过"

# ----------------------------------------------------------------------------- 6. 备份 + 安装
step "6/7 备份并安装"
BACKUP_DIR="$ST_ROOT/nmc-backups/$TIMESTAMP"
mkdir -p "$BACKUP_DIR" || die "无法创建备份目录 $BACKUP_DIR"
info "备份位置：$BACKUP_DIR"

# 6.1 保存账号配置（优先正式位置，其次多余副本里的）
CONFIG_SAVED=""
if [ -f "$BACKEND_TARGET/config.json" ]; then
    cp -p "$BACKEND_TARGET/config.json" "$BACKUP_DIR/config.json" && CONFIG_SAVED="$BACKUP_DIR/config.json"
else
    for d in "${DUP_BACKENDS[@]:-}"; do
        if [ -n "$d" ] && [ -f "$d/config.json" ]; then
            cp -p "$d/config.json" "$BACKUP_DIR/config.json" && CONFIG_SAVED="$BACKUP_DIR/config.json"
            break
        fi
    done
fi
[ -n "$CONFIG_SAVED" ] && ok "已备份账号配置 config.json"

# 6.2 把多余/装错的副本移进备份文件夹（不直接删除，出问题可以还原）
move_aside() {
    local src="$1" label="$2" dest
    dest="$BACKUP_DIR/$label-$(basename "$src")"
    if mv "$src" "$dest" 2>/dev/null; then
        ok "已移走多余副本：$src"
    else
        rm -rf "$src" 2>/dev/null && ok "已删除多余副本：$src" || bad "移不走 $src，请手动删除这个文件夹"
    fi
}
for d in "${DUP_FRONTENDS[@]:-}"; do [ -n "$d" ] && move_aside "$d" "frontend"; done
for d in "${DUP_BACKENDS[@]:-}"; do [ -n "$d" ] && move_aside "$d" "backend"; done
for d in "${WRONG_BACKENDS[@]:-}"; do [ -n "$d" ] && move_aside "$d" "wrong-plugin"; done

# 6.3 前端：整个文件夹替换成全新的，保证不残留旧文件
if [ -d "$FRONTEND_TARGET" ]; then
    mv "$FRONTEND_TARGET" "$BACKUP_DIR/frontend-old" 2>/dev/null || rm -rf "$FRONTEND_TARGET"
fi
mkdir -p "$FRONTEND_TARGET"
cp "$SRC/manifest.json" "$SRC/index.js" "$FRONTEND_TARGET/" || die "复制前端文件失败"
ok "前端已安装：$FRONTEND_TARGET"

# 6.4 后端：覆盖代码文件，保留 config.json 和已装好的网易云 API 依赖
mkdir -p "$BACKEND_TARGET/together-native" "$BACKEND_TARGET/netease-api-runtime"
cp "$SRC/plugin/index.js" "$SRC/plugin/together-bridge.js" "$SRC/plugin/package.json" "$SRC/plugin/config.example.json" "$BACKEND_TARGET/" || die "复制后端文件失败"
[ -f "$SRC/plugin/together-native/service.py" ] && cp "$SRC/plugin/together-native/service.py" "$BACKEND_TARGET/together-native/service.py"
[ -f "$SRC/plugin/.gitignore" ] && cp "$SRC/plugin/.gitignore" "$BACKEND_TARGET/.gitignore"
[ -f "$SRC/README.md" ] && cp "$SRC/README.md" "$BACKEND_TARGET/README.md"
cp "$SRC/plugin/netease-api-runtime/package.json" "$BACKEND_TARGET/netease-api-runtime/package.json"

if [ ! -f "$BACKEND_TARGET/config.json" ]; then
    if [ -n "$CONFIG_SAVED" ]; then
        cp -p "$CONFIG_SAVED" "$BACKEND_TARGET/config.json" && ok "已把你的账号配置搬回正式位置"
    else
        cp "$SRC/plugin/config.example.json" "$BACKEND_TARGET/config.json" && info "已创建新的 config.json（装好后在插件里扫码登录）"
    fi
fi
chmod 600 "$BACKEND_TARGET/config.json" 2>/dev/null || true
ok "后端已安装：$BACKEND_TARGET"

# 6.5 内置网易云 API 依赖
API_APP="$BACKEND_TARGET/netease-api-runtime/node_modules/NeteaseCloudMusicApi/app.js"
HAVE_API_VER="$(json_field "$BACKEND_TARGET/netease-api-runtime/node_modules/NeteaseCloudMusicApi/package.json" version)"
NEED_NPM=0
[ -f "$API_APP" ] || NEED_NPM=1
if [ "$NEED_NPM" = "0" ] && has node; then
    want="$(node -e 'try{const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String((p.dependencies||{}).NeteaseCloudMusicApi||""))}catch(e){}' "$SRC/plugin/netease-api-runtime/package.json" 2>/dev/null)"
    if [ -n "$want" ] && [ -n "$HAVE_API_VER" ] && [ "$want" != "$HAVE_API_VER" ]; then
        info "网易云 API 依赖版本 $HAVE_API_VER -> $want，需要更新"
        NEED_NPM=1
    fi
fi

if [ "$NEED_NPM" = "1" ]; then
    info "正在安装内置网易云 API 依赖（第一次可能要 1~3 分钟）……"
    npm_args=(install --omit=dev --ignore-scripts --no-audit --no-fund)
    is_shared_storage "$BACKEND_TARGET" && npm_args+=(--no-bin-links)
    if (cd "$BACKEND_TARGET/netease-api-runtime" && npm "${npm_args[@]}") >"$BACKUP_DIR/npm-install.log" 2>&1; then
        ok "网易云 API 依赖安装完成"
    else
        info "第一次失败，换国内 npm 镜像再试一次……"
        if (cd "$BACKEND_TARGET/netease-api-runtime" && npm "${npm_args[@]}" --registry=https://registry.npmmirror.com) >>"$BACKUP_DIR/npm-install.log" 2>&1; then
            ok "网易云 API 依赖安装完成（国内镜像）"
        else
            bad "网易云 API 依赖安装失败，日志在：$BACKUP_DIR/npm-install.log"
            fix "换个网络后重新运行本脚本；插件其他部分已经更新好了"
        fi
    fi
else
    ok "网易云 API 依赖已是正确版本，跳过"
fi

# 6.6 打开 enableServerPlugins
if [ -f "$CONFIG_YAML" ] && [ "$SERVER_PLUGINS_OK" != "1" ]; then
    cp -p "$CONFIG_YAML" "$BACKUP_DIR/config.yaml"
    if grep -Eq '^enableServerPlugins:' "$CONFIG_YAML"; then
        sed -i.nmcbak 's/^enableServerPlugins:.*/enableServerPlugins: true/' "$CONFIG_YAML" && rm -f "$CONFIG_YAML.nmcbak"
    else
        printf '\nenableServerPlugins: true\n' >> "$CONFIG_YAML"
    fi
    if grep -Eq '^enableServerPlugins:[[:space:]]*true' "$CONFIG_YAML"; then
        ok "已把 config.yaml 的 enableServerPlugins 改成 true（原文件已备份）"
    else
        bad "没能自动修改 config.yaml"
        fix "手动把 $CONFIG_YAML 里的 enableServerPlugins 改成 true"
    fi
fi

# ----------------------------------------------------------------------------- 7. 校验
step "7/7 校验安装结果"
FAILED=0
FE_VER="$(json_field "$FRONTEND_TARGET/manifest.json" version)"
BE_VER="$(json_field "$BACKEND_TARGET/package.json" version)"
if [ "$FE_VER" = "$NEW_VERSION" ]; then ok "前端版本 v$FE_VER"; else bad "前端版本不对：v$FE_VER（应为 v$NEW_VERSION）"; FAILED=1; fi
if [ "$BE_VER" = "$NEW_VERSION" ]; then ok "后端版本 v$BE_VER"; else bad "后端版本不对：v$BE_VER（应为 v$NEW_VERSION）"; FAILED=1; fi
if node --check "$FRONTEND_TARGET/index.js" >/dev/null 2>&1 && node --check "$BACKEND_TARGET/index.js" >/dev/null 2>&1; then
    ok "代码文件完整"
else
    bad "安装后的代码文件检查没通过"; FAILED=1
fi
remaining=0
for d in "$FRONTEND_PARENT"/* "$DATA_ROOT"/*/extensions/*; do
    [ -d "$d" ] || continue
    if is_our_frontend "$d" && [ "$d" != "$FRONTEND_TARGET" ]; then remaining=$((remaining + 1)); bad "仍有多余副本：$d"; fi
done
[ "$remaining" -eq 0 ] && ok "只保留了一份插件，不会再新旧打架"
[ -f "$API_APP" ] && ok "网易云 API 依赖就绪" || warn "网易云 API 依赖未就绪（搜歌会失败，换网络后重跑本脚本）"

echo
if [ "$FAILED" = "0" ]; then
    printf '%s安装/更新完成：v%s%s\n' "$C_GRN" "$NEW_VERSION" "$C_RST"
else
    printf '%s安装完成但有问题，请把上面的红色 [问题] 截图发给作者%s\n' "$C_RED" "$C_RST"
fi
cat <<EOF

接下来只要做两件事：
  1. 重启酒馆：$( [ "$ST_RUNNING" = "1" ] && echo '回到运行酒馆的 Termux 窗口按 Ctrl + C 停掉，再' )运行
       cd "$ST_ROOT" && node server.js
  2. 手机浏览器清一下这个网页的缓存（只清缓存，不要清 Cookie/网站数据），再重新打开酒馆。
     打开插件后，底部第 4 个分页叫「设置」、里面有「账号 / 界面皮肤 / 桌面歌词」，就是新版了。

备份在：$BACKUP_DIR
以后更新 / 出问题体检，都用同一条命令：
  curl -fsSL https://raw.githubusercontent.com/$REPO/main/mobile-update.sh | bash
  curl -fsSL https://raw.githubusercontent.com/$REPO/main/mobile-update.sh | bash -s -- --doctor
EOF
exit 0
