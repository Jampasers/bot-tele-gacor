#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
#  bot-tele-gacor One-Line Installer (Ubuntu / Debian)
#
#  Copy-paste di VPS:
#    curl -fsSL https://raw.githubusercontent.com/Jampasers/bot-tele-gacor/main/install.sh | bash
#
#  Opsi env (opsional):
#    INSTALL_DIR=/opt/bot-tele-gacor
#    BRANCH=main
#    SERVICE_NAME=bot-tele-gacor
#    REPO_URL=https://github.com/Jampasers/bot-tele-gacor.git
#    SKIP_START=0
# ==============================================================================

REPO_URL="${REPO_URL:-https://github.com/Jampasers/bot-tele-gacor.git}"
BRANCH="${BRANCH:-main}"
INSTALL_DIR="${INSTALL_DIR:-/opt/bot-tele-gacor}"
SERVICE_NAME="${SERVICE_NAME:-bot-tele-gacor}"
SKIP_START="${SKIP_START:-0}"
NONINTERACTIVE="${NONINTERACTIVE:-0}"

# ---- Colors ------------------------------------------------------------------
if [[ -t 1 ]] || [[ -t 2 ]] || [[ -c /dev/tty ]]; then
  C_RESET=$'\033[0m'
  C_BOLD=$'\033[1m'
  C_DIM=$'\033[2m'
  C_RED=$'\033[31m'
  C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'
  C_CYAN=$'\033[36m'
else
  C_RESET=""; C_BOLD=""; C_DIM=""; C_RED=""; C_GREEN=""; C_YELLOW=""; C_CYAN=""
fi

info()    { printf "%s[INFO]%s %s\n" "${C_CYAN}" "${C_RESET}" "$*"; }
success() { printf "%s[OK]%s   %s\n" "${C_GREEN}" "${C_RESET}" "$*"; }
warn()    { printf "%s[WARN]%s %s\n" "${C_YELLOW}" "${C_RESET}" "$*" >&2; }
error()   { printf "%s[ERR]%s  %s\n" "${C_RED}" "${C_RESET}" "$*" >&2; }
die()     { error "$*"; exit 1; }

on_error() {
  local line="$1"
  error "Instalasi terhenti di baris ${line}. Cek pesan error di atas."
}
trap 'on_error $LINENO' ERR

usage() {
  cat <<EOF
bot-tele-gacor Installer

Penggunaan:
  curl -fsSL https://raw.githubusercontent.com/Jampasers/bot-tele-gacor/main/install.sh | bash

Atau jalankan langsung:
  bash install.sh [opsi]

Opsi:
  --dir <path>        Direktori instalasi (default: /opt/bot-tele-gacor)
  --branch <name>     Branch git yang diinstall (default: main)
  --service <name>    Nama systemd service (default: bot-tele-gacor)
  --no-start          Jangan langsung jalankan service setelah install
  -h, --help          Tampilkan bantuan ini
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir)      INSTALL_DIR="${2:?Missing value for --dir}"; shift 2 ;;
    --branch)   BRANCH="${2:?Missing value for --branch}"; shift 2 ;;
    --service)  SERVICE_NAME="${2:?Missing value for --service}"; shift 2 ;;
    --no-start) SKIP_START=1; shift ;;
    -h|--help)  usage; exit 0 ;;
    *)          die "Opsi tidak dikenal: $1 (gunakan --help)" ;;
  esac
done

# ---- Privilege & User Detection ----------------------------------------------
if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
  SUDO=""
  RUN_USER="${SUDO_USER:-root}"
else
  command -v sudo >/dev/null 2>&1 || die "Jalankan sebagai root atau install sudo terlebih dahulu."
  SUDO="sudo"
  RUN_USER="$(id -un)"
fi

RUN_GROUP="$(id -gn "${RUN_USER}")"
RUN_HOME="$(getent passwd "${RUN_USER}" | cut -d: -f6)"
[[ -n "${RUN_HOME}" ]] || RUN_HOME="${HOME:-/root}"

as_run_user() {
  if [[ "$(id -un)" == "${RUN_USER}" ]]; then
    "$@"
  else
    sudo -u "${RUN_USER}" -H "$@"
  fi
}

# ---- Interactive Input Helpers (safe with curl | bash) -----------------------
has_tty() {
  [[ "${NONINTERACTIVE}" != "1" ]] && { [[ -t 0 ]] || [[ -r /dev/tty ]]; }
}

tty_read() {
  local prompt="$1"
  local var_name="$2"
  local secret="${3:-0}"
  local val=""

  if [[ "${secret}" == "1" ]]; then
    if [[ -r /dev/tty ]]; then
      read -r -s -p "${prompt}" val </dev/tty
      printf "\n" >/dev/tty
    else
      read -r -s -p "${prompt}" val
      printf "\n"
    fi
  else
    if [[ -r /dev/tty ]]; then
      read -r -p "${prompt}" val </dev/tty
    else
      read -r -p "${prompt}" val
    fi
  fi

  printf -v "${var_name}" '%s' "${val}"
}

prompt_value() {
  local label="$1"
  local default_val="${2:-}"
  local required="${3:-0}"
  local secret="${4:-0}"
  local out_var="$5"
  local input=""

  while true; do
    if [[ -n "${default_val}" ]]; then
      tty_read "  ${label} [${default_val}]: " input "${secret}"
      input="${input:-${default_val}}"
    else
      tty_read "  ${label}: " input "${secret}"
    fi
    # Trim leading/trailing whitespace
    input="${input#"${input%%[![:space:]]*}"}"
    input="${input%"${input##*[![:space:]]}"}"

    if [[ "${required}" == "1" && -z "${input}" ]]; then
      warn "Nilai ini wajib diisi."
      continue
    fi
    printf -v "${out_var}" '%s' "${input}"
    return 0
  done
}

prompt_yes_no() {
  local prompt="$1"
  local default="${2:-y}"
  local answer=""
  local hint="[Y/n]"
  [[ "${default}" == "n" ]] && hint="[y/N]"

  if ! has_tty; then
    [[ "${default}" == "y" ]]
    return
  fi

  while true; do
    tty_read "  ${prompt} ${hint}: " answer 0
    answer="${answer:-${default}}"
    case "${answer}" in
      [Yy]|[Yy][Ee][Ss]) return 0 ;;
      [Nn]|[Nn][Oo])     return 1 ;;
      *) warn "Jawab y atau n." ;;
    esac
  done
}

# ---- Banner ------------------------------------------------------------------
print_banner() {
  printf "\n%s" "${C_BOLD}${C_CYAN}"
  cat <<'EOF'
  ======================================================
     bot-tele-gacor  •  One-Line VPS Auto Installer
  ======================================================
EOF
  printf "%s\n" "${C_RESET}"
  info "Repo        : ${REPO_URL} (${BRANCH})"
  info "Install dir : ${INSTALL_DIR}"
  info "Service     : ${SERVICE_NAME} (user: ${RUN_USER})"
  printf "\n"
}

# ---- OS Check ----------------------------------------------------------------
check_os() {
  if ! command -v apt-get >/dev/null 2>&1; then
    die "Installer ini mendukung Ubuntu/Debian (apt-get tidak ditemukan)."
  fi
  if [[ -r /etc/os-release ]]; then
    # shellcheck disable=SC1091
    source /etc/os-release
    info "OS terdeteksi: ${PRETTY_NAME:-Linux}"
  fi
}

# ---- Apt Package Helpers -----------------------------------------------------
pick_available_pkg() {
  local candidate
  for candidate in "$@"; do
    if apt-cache show "${candidate}" >/dev/null 2>&1; then
      printf '%s\n' "${candidate}"
      return 0
    fi
  done
  return 1
}

install_system_deps() {
  info "Memperbarui indeks paket dan memasang dependensi sistem..."
  export DEBIAN_FRONTEND=noninteractive
  ${SUDO} apt-get update -qq

  local base_pkgs=(
    git
    curl
    ca-certificates
    gnupg
    openssl
    build-essential
    python3
  )
  ${SUDO} apt-get install -y -qq "${base_pkgs[@]}"

  # Puppeteer / headless Chromium shared libraries (Ubuntu 22.04/24.04 & Debian 11/12)
  info "Memasang library Chromium untuk fitur Receipt (Puppeteer)..."
  local chrome_pkgs=()
  local pkg_groups=(
    "libnss3"
    "libnspr4"
    "libatk1.0-0t64 libatk1.0-0"
    "libatk-bridge2.0-0t64 libatk-bridge2.0-0"
    "libcups2t64 libcups2"
    "libdrm2"
    "libdbus-1-3"
    "libxkbcommon0"
    "libxcomposite1"
    "libxdamage1"
    "libxfixes3"
    "libxrandr2"
    "libgbm1"
    "libasound2t64 libasound2"
    "libpango-1.0-0"
    "libcairo2"
    "libxshmfence1"
    "fonts-liberation"
    "xdg-utils"
  )

  local group chosen
  for group in "${pkg_groups[@]}"; do
    # shellcheck disable=SC2086
    if chosen="$(pick_available_pkg ${group})"; then
      chrome_pkgs+=("${chosen}")
    fi
  done

  if [[ "${#chrome_pkgs[@]}" -gt 0 ]]; then
    ${SUDO} apt-get install -y -qq "${chrome_pkgs[@]}"
  fi
  success "Dependensi sistem terpasang."
}

# ---- Node.js 22+ & pnpm ------------------------------------------------------
install_node_and_pnpm() {
  local need_node=1
  if command -v node >/dev/null 2>&1; then
    local node_major
    node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
    if [[ "${node_major}" -ge 22 ]]; then
      need_node=0
      success "Node.js $(node -v) sudah memenuhi syarat (>= 22)."
    else
      warn "Node.js $(node -v) terdeteksi (< 22). Upgrade ke Node.js 22..."
    fi
  fi

  if [[ "${need_node}" -eq 1 ]]; then
    info "Memasang Node.js 22 LTS (NodeSource)..."
    curl -fsSL https://deb.nodesource.com/setup_22.x | ${SUDO} -E bash - >/dev/null
    ${SUDO} apt-get install -y -qq nodejs
    success "Node.js $(node -v) terpasang."
  fi

  if ! command -v pnpm >/dev/null 2>&1; then
    info "Memasang pnpm..."
    if command -v corepack >/dev/null 2>&1; then
      ${SUDO} corepack enable >/dev/null 2>&1 || true
      ${SUDO} corepack prepare pnpm@latest --activate >/dev/null 2>&1 || ${SUDO} npm install -g pnpm
    else
      ${SUDO} npm install -g pnpm
    fi
  fi
  success "pnpm $(pnpm -v) siap digunakan."
}

# ---- Redis Setup -------------------------------------------------------------
ensure_local_redis() {
  info "Memasang & menyalakan Redis lokal (redis-server)..."
  ${SUDO} apt-get install -y -qq redis-server
  if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files 2>/dev/null | grep -q '^redis-server\.service'; then
    ${SUDO} systemctl enable --now redis-server
  elif command -v service >/dev/null 2>&1; then
    ${SUDO} service redis-server start || true
  fi
  success "Redis lokal aktif di redis://127.0.0.1:6379."
}

# ---- Clone / Update Repository -----------------------------------------------
sync_repository() {
  if [[ -d "${INSTALL_DIR}/.git" ]]; then
    info "Direktori ${INSTALL_DIR} sudah ada. Memperbarui repository..."
    ${SUDO} chown -R "${RUN_USER}:${RUN_GROUP}" "${INSTALL_DIR}"
    as_run_user git -C "${INSTALL_DIR}" fetch origin "${BRANCH}"
    as_run_user git -C "${INSTALL_DIR}" checkout "${BRANCH}"
    if ! as_run_user git -C "${INSTALL_DIR}" pull --ff-only origin "${BRANCH}"; then
      warn "git pull --ff-only gagal (mungkin ada perubahan lokal). Melanjutkan dengan kode yang ada."
    fi
    success "Repository diperbarui."
  else
    if [[ -e "${INSTALL_DIR}" ]] && [[ -n "$(ls -A "${INSTALL_DIR}" 2>/dev/null || true)" ]]; then
      die "Direktori ${INSTALL_DIR} sudah ada dan tidak kosong (bukan git repo). Hapus dulu atau pakai --dir <path-lain>."
    fi
    info "Cloning repository ke ${INSTALL_DIR}..."
    ${SUDO} mkdir -p "${INSTALL_DIR}"
    ${SUDO} chown -R "${RUN_USER}:${RUN_GROUP}" "${INSTALL_DIR}"
    as_run_user git clone --branch "${BRANCH}" --single-branch "${REPO_URL}" "${INSTALL_DIR}"
    success "Repository berhasil di-clone."
  fi
}

# ---- Dependencies & Build ----------------------------------------------------
build_application() {
  local extra_path=""
  if command -v node >/dev/null 2>&1; then
    extra_path="$(dirname "$(command -v node)"):"
  fi
  if command -v pnpm >/dev/null 2>&1; then
    extra_path="${extra_path}$(dirname "$(command -v pnpm)"):"
  fi
  local run_path="${extra_path}/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

  info "Memasang dependency Node.js dengan pnpm (bisa makan 1-2 menit)..."
  if ! as_run_user env "PATH=${run_path}" bash -c 'cd "$1" && pnpm install --frozen-lockfile' _ "${INSTALL_DIR}"; then
    warn "pnpm install --frozen-lockfile gagal, mencoba pnpm install..."
    as_run_user env "PATH=${run_path}" bash -c 'cd "$1" && pnpm install' _ "${INSTALL_DIR}"
  fi

  info "Memastikan browser Chromium untuk Puppeteer tersedia..."
  if ! as_run_user env "PATH=${run_path}" bash -c 'cd "$1" && pnpm exec puppeteer browsers install chrome' _ "${INSTALL_DIR}" >/dev/null 2>&1; then
    warn "Gagal otomatis install Chromium via Puppeteer. Jika receipt gagal render, jalankan manual: cd ${INSTALL_DIR} && pnpm exec puppeteer browsers install chrome"
  else
    success "Chromium Puppeteer siap."
  fi

  info "Building TypeScript (pnpm build)..."
  as_run_user env "PATH=${run_path}" bash -c 'cd "$1" && pnpm build' _ "${INSTALL_DIR}"
  success "Build selesai (dist/src/index.js)."
}

# ---- .env Writer (literal, safe against $, `, \ expansion) -------------------
write_env_line() {
  local key="$1"
  local val="$2"
  local file="$3"
  printf '%s=%s\n' "${key}" "${val}" >> "${file}"
}

read_env_value() {
  local key="$1"
  local file="$2"
  [[ -f "${file}" ]] || return 0
  awk -F= -v k="${key}" '$1 == k { sub(/^[^=]*=/, ""); print; exit }' "${file}"
}

configure_env() {
  local env_file="${INSTALL_DIR}/.env"

  if [[ -f "${env_file}" ]]; then
    info "File konfigurasi ditemukan: ${env_file}"
    if prompt_yes_no "Gunakan .env yang sudah ada tanpa mengubahnya?" "y"; then
      local existing_redis
      existing_redis="$(read_env_value "REDIS_URL" "${env_file}")"
      if [[ "${existing_redis}" =~ ^redis://(127\.0\.0\.1|localhost) ]]; then
        ensure_local_redis
      fi
      success "Menggunakan .env yang sudah ada."
      return 0
    fi
    local backup_file="${env_file}.bak.$(date +%Y%m%d%H%M%S)"
    cp "${env_file}" "${backup_file}"
    chmod 600 "${backup_file}"
    info "Backup .env lama disimpan ke ${backup_file}"
  fi

  if ! has_tty; then
    warn "Mode non-interaktif terdeteksi. Menyalin .env.example ke .env — edit .env sebelum menyalakan service."
    as_run_user cp "${INSTALL_DIR}/.env.example" "${env_file}"
    chmod 600 "${env_file}"
    SKIP_START=1
    return 0
  fi

  printf "\n%s%s--- Konfigurasi .env bot-tele-gacor ---%s\n" "${C_BOLD}" "${C_CYAN}" "${C_RESET}"
  printf "%sTips: Credential GoBiz/QRIS bisa diisi sekarang atau nanti langsung dari Telegram via /panel.%s\n\n" "${C_DIM}" "${C_RESET}"

  local bot_token="" mongodb_uri="" mongodb_db="" redis_url="" admin_ids="" admin_contact=""
  local port="3000" vps_secret=""
  local gopay_merchant_id="" gojek_email="" gojek_password="" gopay_token="" qris_payload="" qris_image_path=""
  local gpt_api_key=""

  prompt_value "BOT_TOKEN (dari @BotFather)" "" 1 0 bot_token
  while true; do
    prompt_value "MONGODB_URI (MongoDB Atlas / replica set, tanpa nama DB)" "" 1 0 mongodb_uri
    if [[ "${mongodb_uri}" =~ ^mongodb(\+srv)?:// ]]; then
      break
    fi
    warn "MONGODB_URI harus diawali mongodb:// atau mongodb+srv://"
  done
  prompt_value "MONGODB_DATABASE_NAME" "telegram-digital-store" 1 0 mongodb_db

  printf "\n"
  if prompt_yes_no "Install & pakai Redis lokal otomatis di VPS ini? (disarankan)" "y"; then
    ensure_local_redis
    redis_url="redis://127.0.0.1:6379"
  else
    while true; do
      prompt_value "REDIS_URL (contoh: rediss://default:pass@host:6379)" "" 1 0 redis_url
      if [[ "${redis_url}" =~ ^rediss?:// ]]; then
        break
      fi
      warn "REDIS_URL harus diawali redis:// atau rediss://"
    done
  fi

  printf "\n"
  prompt_value "ADMIN_TELEGRAM_IDS (ID Telegram admin, pisah koma jika >1)" "" 0 0 admin_ids
  prompt_value "ADMIN_CONTACT (opsional, contoh: @admin)" "" 0 0 admin_contact
  prompt_value "PORT health server" "3000" 1 0 port

  vps_secret="$(openssl rand -hex 32)"
  info "VPS_CREDENTIAL_SECRET otomatis dibuat (64 karakter hex)."

  printf "\n"
  if prompt_yes_no "Isi konfigurasi Payment GoBiz/QRIS sekarang? (bisa juga nanti lewat /panel)" "n"; then
    prompt_value "GOPAY_MERCHANT_ID (opsional)" "" 0 0 gopay_merchant_id
    prompt_value "GOJEK_EMAIL (opsional)" "" 0 0 gojek_email
    if [[ -n "${gojek_email}" ]]; then
      prompt_value "GOJEK_PASSWORD" "" 0 1 gojek_password
    else
      prompt_value "GOPAY_ACCESS_TOKEN (opsional)" "" 0 1 gopay_token
    fi
    prompt_value "QRIS_STATIC_PAYLOAD (opsional, kosongkan jika pakai qris.png)" "" 0 0 qris_payload
    if [[ -z "${qris_payload}" && -f "${INSTALL_DIR}/qris.png" ]]; then
      prompt_value "QRIS_IMAGE_PATH (opsional)" "./qris.png" 0 0 qris_image_path
    fi
  fi

  if prompt_yes_no "Isi GPT_API_KEY sekarang? (opsional)" "n"; then
    prompt_value "GPT_API_KEY" "" 0 1 gpt_api_key
  fi

  local tmp_env
  tmp_env="$(mktemp)"
  chmod 600 "${tmp_env}"

  cat > "${tmp_env}" <<'EOF'
# Generated by bot-tele-gacor install.sh
EOF
  write_env_line "NODE_ENV" "production" "${tmp_env}"
  write_env_line "PORT" "${port}" "${tmp_env}"
  write_env_line "BOT_TOKEN" "${bot_token}" "${tmp_env}"
  write_env_line "MONGODB_URI" "${mongodb_uri}" "${tmp_env}"
  write_env_line "MONGODB_DATABASE_NAME" "${mongodb_db}" "${tmp_env}"
  write_env_line "REDIS_URL" "${redis_url}" "${tmp_env}"
  write_env_line "ADMIN_TELEGRAM_IDS" "${admin_ids}" "${tmp_env}"
  write_env_line "ADMIN_CONTACT" "${admin_contact}" "${tmp_env}"
  write_env_line "VPS_CREDENTIAL_SECRET" "${vps_secret}" "${tmp_env}"
  write_env_line "VPS_SSH_PRIVATE_KEY_PATH" "" "${tmp_env}"
  write_env_line "PAYMENT_PROVIDER" "gobiz" "${tmp_env}"
  write_env_line "GOPAY_MERCHANT_ID" "${gopay_merchant_id}" "${tmp_env}"
  write_env_line "GOJEK_EMAIL" "${gojek_email}" "${tmp_env}"
  write_env_line "GOJEK_PASSWORD" "${gojek_password}" "${tmp_env}"
  write_env_line "GOPAY_ACCESS_TOKEN" "${gopay_token}" "${tmp_env}"
  write_env_line "QRIS_STATIC_PAYLOAD" "${qris_payload}" "${tmp_env}"
  write_env_line "QRIS_IMAGE_PATH" "${qris_image_path}" "${tmp_env}"
  write_env_line "PAYMENT_INTERVAL_MS" "5000" "${tmp_env}"
  write_env_line "PAYMENT_EXPIRY_MINUTES" "15" "${tmp_env}"
  write_env_line "DEFAULT_CURRENCY" "IDR" "${tmp_env}"
  write_env_line "GPT_API_BASE_URL" "https://gpt.dankastur.com" "${tmp_env}"
  write_env_line "GPT_API_KEY" "${gpt_api_key}" "${tmp_env}"
  write_env_line "GPT_MAX_CREATE_RETRIES" "5" "${tmp_env}"
  write_env_line "GPT_POLL_TIMEOUT_MS" "600000" "${tmp_env}"

  ${SUDO} mv "${tmp_env}" "${env_file}"
  ${SUDO} chown "${RUN_USER}:${RUN_GROUP}" "${env_file}"
  ${SUDO} chmod 600 "${env_file}"
  success "File ${env_file} berhasil dibuat (permission 600)."
}

# ---- Systemd Service & Management CLI ----------------------------------------
install_systemd_service() {
  if ! command -v systemctl >/dev/null 2>&1 || [[ ! -d /run/systemd/system ]]; then
    warn "systemd tidak aktif di environment ini. Lewati pembuatan service."
    warn "Jalankan manual dengan: cd ${INSTALL_DIR} && pnpm start"
    return 0
  fi

  local node_bin
  node_bin="$(command -v node)"
  local node_dir
  node_dir="$(dirname "${node_bin}")"
  local service_file="/etc/systemd/system/${SERVICE_NAME}.service"

  info "Membuat systemd service: ${service_file}"
  ${SUDO} tee "${service_file}" >/dev/null <<EOF
[Unit]
Description=bot-tele-gacor Telegram Digital Store Bot
After=network-online.target redis-server.service
Wants=network-online.target

[Service]
Type=simple
User=${RUN_USER}
Group=${RUN_GROUP}
WorkingDirectory=${INSTALL_DIR}
Environment=NODE_ENV=production
Environment=HOME=${RUN_HOME}
Environment=PATH=${node_dir}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ExecStart=${node_bin} dist/src/index.js
Restart=always
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=30
StandardOutput=journal
StandardError=journal
SyslogIdentifier=${SERVICE_NAME}

[Install]
WantedBy=multi-user.target
EOF

  ${SUDO} systemctl daemon-reload
  ${SUDO} systemctl enable "${SERVICE_NAME}" >/dev/null

  if [[ "${SKIP_START}" == "1" ]]; then
    info "SKIP_START=1: service tidak langsung dinyalakan."
  else
    info "Menyalakan service ${SERVICE_NAME}..."
    ${SUDO} systemctl restart "${SERVICE_NAME}"
    sleep 3
    if ${SUDO} systemctl is-active --quiet "${SERVICE_NAME}"; then
      success "Service ${SERVICE_NAME} aktif dan berjalan!"
    else
      warn "Service ${SERVICE_NAME} belum aktif. Cek log dengan: journalctl -u ${SERVICE_NAME} -n 50 --no-pager"
    fi
  fi
}

install_cli_helper() {
  local cli_path="/usr/local/bin/${SERVICE_NAME}"
  local node_dir=""
  if command -v node >/dev/null 2>&1; then
    node_dir="$(dirname "$(command -v node)"):"
  fi
  info "Memasang helper command: ${cli_path}"

  ${SUDO} tee "${cli_path}" >/dev/null <<EOF
#!/usr/bin/env bash
set -euo pipefail

SERVICE_NAME="${SERVICE_NAME}"
INSTALL_DIR="${INSTALL_DIR}"
BRANCH="${BRANCH}"
RUN_USER="${RUN_USER}"
RUN_PATH="${node_dir}/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

SUDO=""
if [[ "\${EUID:-\$(id -u)}" -ne 0 ]]; then
  SUDO="sudo"
fi

as_user() {
  if [[ "\$(id -un)" == "\${RUN_USER}" ]]; then
    "\$@"
  else
    sudo -u "\${RUN_USER}" -H "\$@"
  fi
}

case "\${1:-help}" in
  start)   \${SUDO} systemctl start "\${SERVICE_NAME}" && echo "Service \${SERVICE_NAME} dinyalakan." ;;
  stop)    \${SUDO} systemctl stop "\${SERVICE_NAME}" && echo "Service \${SERVICE_NAME} dihentikan." ;;
  restart) \${SUDO} systemctl restart "\${SERVICE_NAME}" && echo "Service \${SERVICE_NAME} direstart." ;;
  status)  \${SUDO} systemctl status "\${SERVICE_NAME}" --no-pager ;;
  logs)    shift || true; \${SUDO} journalctl -u "\${SERVICE_NAME}" -f "\$@" ;;
  env)
    EDITOR_BIN="\${EDITOR:-nano}"
    command -v "\${EDITOR_BIN}" >/dev/null 2>&1 || EDITOR_BIN="vi"
    \${SUDO} "\${EDITOR_BIN}" "\${INSTALL_DIR}/.env"
    echo "Setelah edit .env, jalankan: ${SERVICE_NAME} restart"
    ;;
  update)
    echo "Memperbarui \${SERVICE_NAME} di \${INSTALL_DIR}..."
    as_user git -C "\${INSTALL_DIR}" fetch origin "\${BRANCH}"
    as_user git -C "\${INSTALL_DIR}" pull --ff-only origin "\${BRANCH}"
    as_user env "PATH=\${RUN_PATH}" bash -c 'cd "\$1" && (pnpm install --frozen-lockfile || pnpm install) && pnpm build' _ "\${INSTALL_DIR}"
    \${SUDO} systemctl restart "\${SERVICE_NAME}"
    echo "Update selesai dan service direstart."
    ;;
  uninstall)
    read -r -p "Hentikan dan hapus service \${SERVICE_NAME}? [y/N]: " ans
    [[ "\${ans}" =~ ^[Yy]\$ ]] || exit 0
    \${SUDO} systemctl disable --now "\${SERVICE_NAME}" 2>/dev/null || true
    \${SUDO} rm -f "/etc/systemd/system/\${SERVICE_NAME}.service"
    \${SUDO} systemctl daemon-reload
    read -r -p "Hapus juga folder \${INSTALL_DIR} (termasuk .env)? [y/N]: " del_dir
    if [[ "\${del_dir}" =~ ^[Yy]\$ ]]; then
      \${SUDO} rm -rf "\${INSTALL_DIR}"
      echo "Folder \${INSTALL_DIR} dihapus."
    fi
    \${SUDO} rm -f "/usr/local/bin/\${SERVICE_NAME}"
    echo "Uninstall selesai."
    ;;
  *)
    cat <<USAGE
Penggunaan: ${SERVICE_NAME} <command>

Commands:
  status      Cek status service bot
  logs        Lihat log realtime (Ctrl+C untuk keluar)
  restart     Restart bot
  start       Jalankan bot
  stop        Hentikan bot
  env         Edit file .env
  update      Git pull, build ulang, dan restart bot
  uninstall   Hapus service (dan opsional folder bot)
USAGE
    ;;
esac
EOF

  ${SUDO} chmod +x "${cli_path}"
  success "Helper command '${SERVICE_NAME}' siap dipakai."
}

print_summary() {
  local port
  port="$(read_env_value "PORT" "${INSTALL_DIR}/.env" || true)"
  port="${port:-3000}"

  printf "\n%s%s======================================================%s\n" "${C_BOLD}" "${C_GREEN}" "${C_RESET}"
  printf "%s%s  Instalasi bot-tele-gacor selesai!%s\n" "${C_BOLD}" "${C_GREEN}" "${C_RESET}"
  printf "%s%s======================================================%s\n\n" "${C_BOLD}" "${C_GREEN}" "${C_RESET}"
  cat <<EOF
Lokasi project : ${INSTALL_DIR}
File .env      : ${INSTALL_DIR}/.env
Health check   : curl http://127.0.0.1:${port}/health

Perintah manajemen:
  ${SERVICE_NAME} status     # Cek status bot
  ${SERVICE_NAME} logs       # Lihat log realtime
  ${SERVICE_NAME} restart    # Restart bot
  ${SERVICE_NAME} env        # Edit konfigurasi .env
  ${SERVICE_NAME} update     # Pull update terbaru & rebuild
  ${SERVICE_NAME} uninstall  # Hapus instalasi

Langkah selanjutnya:
  1. Cek log dengan '${SERVICE_NAME} logs' untuk memastikan MongoDB, Redis, dan Bot terhubung.
  2. Kirim /start atau /panel ke bot Telegram Anda untuk mengatur produk & payment GoBiz/QRIS.
EOF
}

# ---- Main --------------------------------------------------------------------
main() {
  print_banner
  check_os
  install_system_deps
  install_node_and_pnpm
  sync_repository
  build_application
  configure_env
  install_systemd_service
  install_cli_helper
  print_summary
}

main
