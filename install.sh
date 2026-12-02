#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Starlight VPS Panel — Script de Instalação Automatizada
# - Instala Docker e Traefik (v3 com plugin local Cloudflare IP AllowList)
# - Baixa o painel via repositório Git em /opt/starlight
# - Configura arquivos dos usuários em /starlight
# - Compila imagem customizada "starlight" (Node 24.22.1) para este dispositivo
# - Sobe container "starlight" com todos os devices para detecção de GPU
# ==============================================================================

PANEL_DIR="/opt/starlight"
USER_DATA_DIR="/starlight"
IMAGE_NAME="starlight"
CONTAINER_NAME="starlight"
TRAEFIK_CONTAINER="traefik"

STARLIGHT_REPO="${STARLIGHT_REPO:-https://github.com/RyanPhpJs/starlight.git}"
STARLIGHT_BRANCH="${STARLIGHT_BRANCH:-main}"
PANEL_PORT="${PANEL_PORT:-2053}"
SSL_DOMAIN="${SSL_DOMAIN:-}"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m'

log_info()  { echo -e "${BLUE}[Starlight]${NC} $*"; }
log_ok()    { echo -e "${GREEN}[OK]${NC} $*"; }
log_warn()  { echo -e "${YELLOW}[AVISO]${NC} $*"; }
log_error() { echo -e "${RED}[ERRO]${NC} $*" >&2; }

usage() {
  cat <<EOF
Uso: sudo bash install.sh [opções]

Opções:
  --repo <url>        URL do repositório Git do Starlight Panel (ou env STARLIGHT_REPO)
  --branch <branch>   Branch Git a instalar (padrão: main)
  --port <porta>      Porta HTTPS do painel (padrão: 2053)
  --ssl-domain <host> Domínio/IP adicional para o certificado SSL autoassinado
  -h, --help          Exibe esta ajuda

Exemplo:
  sudo bash install.sh --repo https://github.com/seu-usuario/starlight-panel.git
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo)
      STARLIGHT_REPO="${2:-}"
      shift 2
      ;;
    --branch)
      STARLIGHT_BRANCH="${2:-main}"
      shift 2
      ;;
    --port)
      PANEL_PORT="${2:-8300}"
      shift 2
      ;;
    --ssl-domain)
      SSL_DOMAIN="${2:-}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      log_error "Opção desconhecida: $1"
      usage
      exit 1
      ;;
  esac
done

# 1. Verificação de root
if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  log_error "Execute este script como root (ex.: sudo bash install.sh)."
  exit 1
fi

if [[ ! "$PANEL_PORT" =~ ^[0-9]+$ ]] || (( PANEL_PORT < 1 || PANEL_PORT > 65535 )); then
  log_error "Porta inválida: $PANEL_PORT (use 1–65535)."
  exit 1
fi

# Solicita URL do repositório Git se não informada
if [[ -z "$STARLIGHT_REPO" ]]; then
  if [[ -d "$PANEL_DIR/.git" ]]; then
    STARLIGHT_REPO="$(git -C "$PANEL_DIR" remote get-url origin 2>/dev/null || true)"
  fi
fi

if [[ -z "$STARLIGHT_REPO" ]]; then
  if [[ -t 0 ]]; then
    read -r -p "Informe a URL do repositório Git do Starlight Panel: " STARLIGHT_REPO
  fi
fi

if [[ -z "$STARLIGHT_REPO" ]]; then
  log_error "Repositório Git não informado. Use --repo <url> ou defina STARLIGHT_REPO."
  exit 1
fi

echo -e "${CYAN}${BOLD}"
echo "=========================================================="
echo "           Starlight VPS Panel — Instalador               "
echo "=========================================================="
echo -e "${NC}"
log_info "Painel:            ${PANEL_DIR}"
log_info "Arquivos usuários: ${USER_DATA_DIR}"
log_info "Repositório Git:   ${STARLIGHT_REPO} (branch: ${STARLIGHT_BRANCH})"
log_info "Imagem Docker:     ${IMAGE_NAME} (Node 24.22.1)"
log_info "Porta HTTPS:       ${PANEL_PORT}"
echo ""

# 2. Instalar pré-requisitos do sistema
install_prerequisites() {
  log_info "Verificando dependências básicas (curl, git, openssl, ca-certificates)..."
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -y >/dev/null
    apt-get install -y --no-install-recommends ca-certificates curl git gnupg openssl >/dev/null
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y ca-certificates curl git openssl >/dev/null
  elif command -v yum >/dev/null 2>&1; then
    yum install -y ca-certificates curl git openssl >/dev/null
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache ca-certificates curl git openssl bash >/dev/null
  else
    log_warn "Gerenciador de pacotes não reconhecido; assumindo curl, git e openssl já instalados."
  fi

  for bin in curl git openssl; do
    if ! command -v "$bin" >/dev/null 2>&1; then
      log_error "Dependência obrigatória não encontrada: $bin"
      exit 1
    fi
  done
  log_ok "Dependências básicas prontas."
}

# 3. Instalar e iniciar o Docker
install_docker() {
  if command -v docker >/dev/null 2>&1; then
    log_ok "Docker já instalado: $(docker --version)"
  else
    log_info "Instalando Docker via script oficial (get.docker.com)..."
    curl -fsSL https://get.docker.com | sh
    log_ok "Docker instalado: $(docker --version)"
  fi

  if command -v systemctl >/dev/null 2>&1; then
    systemctl enable docker >/dev/null 2>&1 || true
    systemctl start docker >/dev/null 2>&1 || true
  elif command -v service >/dev/null 2>&1; then
    service docker start >/dev/null 2>&1 || true
  fi

  local tries=0
  until docker info >/dev/null 2>&1; do
    tries=$((tries + 1))
    if (( tries > 20 )); then
      log_error "O daemon do Docker não respondeu após aguardar a inicialização."
      exit 1
    fi
    sleep 1
  done
  log_ok "Daemon do Docker ativo."
}

# 4. Baixar/atualizar o código do painel via Git em /opt/starlight
sync_panel_repository() {
  log_info "Preparando diretórios ${PANEL_DIR} e ${USER_DATA_DIR}..."
  mkdir -p \
    "${USER_DATA_DIR}/workspaces" \
    "${USER_DATA_DIR}/backups"

  if [[ -d "${PANEL_DIR}/.git" ]]; then
    log_info "Repositório Git já existe em ${PANEL_DIR}. Atualizando branch '${STARLIGHT_BRANCH}'..."
    git -C "$PANEL_DIR" remote set-url origin "$STARLIGHT_REPO"
    git -C "$PANEL_DIR" fetch origin "$STARLIGHT_BRANCH"
    git -C "$PANEL_DIR" checkout "$STARLIGHT_BRANCH"
    git -C "$PANEL_DIR" pull --ff-only origin "$STARLIGHT_BRANCH" || git -C "$PANEL_DIR" reset --hard "origin/${STARLIGHT_BRANCH}"
  else
    if [[ -d "$PANEL_DIR" ]] && [[ -n "$(ls -A "$PANEL_DIR" 2>/dev/null || true)" ]]; then
      log_info "Clonando repositório em diretório temporário e sincronizando em ${PANEL_DIR}..."
      local tmp_clone
      tmp_clone="$(mktemp -d)"
      git clone --branch "$STARLIGHT_BRANCH" --single-branch "$STARLIGHT_REPO" "$tmp_clone"
      cp -a "${tmp_clone}/." "$PANEL_DIR/"
      rm -rf "$tmp_clone"
    else
      mkdir -p "$(dirname "$PANEL_DIR")"
      rm -rf "$PANEL_DIR"
      log_info "Clonando repositório em ${PANEL_DIR}..."
      git clone --branch "$STARLIGHT_BRANCH" --single-branch "$STARLIGHT_REPO" "$PANEL_DIR"
    fi
  fi

  mkdir -p \
    "${PANEL_DIR}/conf/ssl" \
    "${PANEL_DIR}/conf/traefik/dynamic" \
    "${PANEL_DIR}/conf/traefik/plugins-local" \
    "${PANEL_DIR}/db" \
    "${PANEL_DIR}/data/lsp"

  log_ok "Código do painel pronto em ${PANEL_DIR}."
}

# 5. Configurar SSL autoassinado e conf/panel.json inicial (sem USER/PASS para ativar /setup)
configure_panel_files() {
  local key_path="${PANEL_DIR}/conf/ssl/key.pem"
  local cert_path="${PANEL_DIR}/conf/ssl/cert.pem"
  local conf_path="${PANEL_DIR}/conf/panel.json"

  if [[ ! -f "$key_path" || ! -f "$cert_path" ]]; then
    log_info "Gerando certificado SSL autoassinado em ${PANEL_DIR}/conf/ssl/..."
    local host_name
    host_name="$(hostname -f 2>/dev/null || hostname || echo 'starlight.local')"
    local primary_ip
    primary_ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"

    local san="DNS:localhost,DNS:${host_name},IP:127.0.0.1"
    if [[ -n "$primary_ip" && "$primary_ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      san="${san},IP:${primary_ip}"
    fi
    if [[ -n "$SSL_DOMAIN" ]]; then
      if [[ "$SSL_DOMAIN" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        san="${san},IP:${SSL_DOMAIN}"
      else
        san="${san},DNS:${SSL_DOMAIN}"
      fi
    fi

    openssl req -x509 -nodes -newkey rsa:2048 -days 3650 \
      -keyout "$key_path" \
      -out "$cert_path" \
      -subj "/CN=${SSL_DOMAIN:-$host_name}/O=Starlight Panel" \
      -addext "subjectAltName=${san}" >/dev/null 2>&1 || \
    openssl req -x509 -nodes -newkey rsa:2048 -days 3650 \
      -keyout "$key_path" \
      -out "$cert_path" \
      -subj "/CN=${SSL_DOMAIN:-$host_name}/O=Starlight Panel" >/dev/null 2>&1

    chmod 600 "$key_path"
    chmod 644 "$cert_path"
    log_ok "Certificado SSL gerado."
  else
    log_ok "Certificado SSL já existente preservado."
  fi

  if [[ ! -f "$conf_path" ]]; then
    log_info "Criando ${conf_path} inicial (primeira execução abrirá /setup)..."
    local session_secret
    session_secret="$(openssl rand -hex 48)"
    cat > "$conf_path" <<EOF
{
  "PANEL_PORT": ${PANEL_PORT},
  "SSL_KEY": "conf/ssl/key.pem",
  "SSL_CERT": "conf/ssl/cert.pem",
  "PANEL_SESSION_SECRET": "${session_secret}"
}
EOF
    chmod 600 "$conf_path"
    log_ok "Configuração inicial criada em ${conf_path}."
  else
    log_ok "${conf_path} já existe — preservando credenciais e configurações atuais."
  fi
}

# 6. Instalar e iniciar Traefik v3 com plugin local Cloudflare IP AllowList
setup_traefik() {
  log_info "Baixando imagem oficial traefik:v3..."
  docker pull traefik:v3 >/dev/null

  if docker ps -a --format '{{.Names}}' | grep -qx "$TRAEFIK_CONTAINER"; then
    log_info "Recriando container ${TRAEFIK_CONTAINER} com os volumes de ${PANEL_DIR}..."
    docker rm -f "$TRAEFIK_CONTAINER" >/dev/null 2>&1 || true
  fi

  local traefik_args=(
    --providers.docker=true
    --providers.docker.exposedbydefault=false
    --providers.file.directory=/etc/traefik/dynamic
    --providers.file.watch=true
    --entrypoints.web.address=:80
    --entrypoints.websecure.address=:443
  )

  if [[ -f "${PANEL_DIR}/conf/traefik/plugins-local/src/github.com/starlight-panel/cloudflare-ip-allowlist/cloudflare_ip_allowlist.go" ]]; then
    traefik_args+=(
      --experimental.localPlugins.cloudflareipallowlist.moduleName=github.com/starlight-panel/cloudflare-ip-allowlist
    )
  fi

  docker run -d \
    --name "$TRAEFIK_CONTAINER" \
    --restart unless-stopped \
    --network host \
    -v /var/run/docker.sock:/var/run/docker.sock:ro \
    -v "${PANEL_DIR}/conf/traefik/dynamic:/etc/traefik/dynamic:ro" \
    -v "${PANEL_DIR}/conf/traefik/plugins-local:/plugins-local:ro" \
    traefik:v3 \
    "${traefik_args[@]}" >/dev/null

  log_ok "Traefik iniciado (portas 80/443, Docker provider e plugin local montado)."
}

# 7. Construir imagem Docker customizada "starlight" (Node 24.22.1) para este dispositivo
build_panel_image() {
  log_info "Construindo imagem Docker '${IMAGE_NAME}' baseada em node:24.22.1-bookworm..."
  docker build --pull -t "$IMAGE_NAME" "$PANEL_DIR"
  log_ok "Imagem '${IMAGE_NAME}' criada com sucesso."
}

# 8. Iniciar container do painel com todos os devices para detecção de GPU
start_panel_container() {
  if docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER_NAME"; then
    log_info "Removendo container anterior '${CONTAINER_NAME}'..."
    docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  fi

  local docker_args=(
    -d
    --name "$CONTAINER_NAME"
    --restart unless-stopped
    --network host
    --init
    --privileged
    -e "NODE_ENV=production"
    -e "STARLIGHT_DATA_DIR=${USER_DATA_DIR}"
    -e "WORKSPACE_DIR=${USER_DATA_DIR}/workspaces"
    -e "STARLIGHT_BACKUPS_DIR=${USER_DATA_DIR}/backups"
    -e "PANEL_PORT=${PANEL_PORT}"
    -v /var/run/docker.sock:/var/run/docker.sock
    -v "${PANEL_DIR}/conf:${PANEL_DIR}/conf"
    -v "${PANEL_DIR}/db:${PANEL_DIR}/db"
    -v "${PANEL_DIR}/data:${PANEL_DIR}/data"
    -v "${USER_DATA_DIR}:${USER_DATA_DIR}"
    -v /dev:/dev
    -v /sys:/sys:ro
  )

  # Adiciona explicitamente devices de GPU presentes no host (Intel iGPU/Arc, AMD ROCm/DRI, NVIDIA)
  if [[ -e /dev/dri ]]; then
    docker_args+=(--device /dev/dri:/dev/dri)
  fi
  if [[ -e /dev/kfd ]]; then
    docker_args+=(--device /dev/kfd:/dev/kfd)
  fi
  shopt -s nullglob
  for nv_dev in /dev/nvidia*; do
    if [[ -e "$nv_dev" ]]; then
      docker_args+=(--device "${nv_dev}:${nv_dev}")
    fi
  done
  shopt -u nullglob

  # Habilita --gpus all automaticamente caso NVIDIA Container Runtime esteja configurado no Docker
  if docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -qi 'nvidia'; then
    log_info "NVIDIA Container Runtime detectado — habilitando --gpus all."
    docker_args+=(--gpus all)
  fi

  log_info "Iniciando container '${CONTAINER_NAME}'..."
  docker run "${docker_args[@]}" "$IMAGE_NAME" >/dev/null

  sleep 2
  if ! docker ps --format '{{.Names}}' | grep -qx "$CONTAINER_NAME"; then
    log_error "O container '${CONTAINER_NAME}' não permaneceu em execução. Logs:"
    docker logs --tail 40 "$CONTAINER_NAME" || true
    exit 1
  fi
  log_ok "Container '${CONTAINER_NAME}' em execução!"
}

install_prerequisites
install_docker
sync_panel_repository
configure_panel_files
setup_traefik
build_panel_image
start_panel_container

SERVER_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || echo '127.0.0.1')"

echo ""
echo -e "${GREEN}${BOLD}==========================================================${NC}"
echo -e "${GREEN}${BOLD}  Starlight VPS Panel instalado com sucesso!${NC}"
echo -e "${GREEN}${BOLD}==========================================================${NC}"
echo -e "  Painel (Instalação):  ${BOLD}${PANEL_DIR}${NC}"
echo -e "  Dados dos Usuários:   ${BOLD}${USER_DATA_DIR}${NC}"
echo -e "  Imagem construída:    ${BOLD}${IMAGE_NAME}${NC} (node:24.22.1-bookworm)"
echo -e "  Containers ativos:    ${BOLD}${TRAEFIK_CONTAINER}${NC}, ${BOLD}${CONTAINER_NAME}${NC}"
echo ""
echo -e "  Acesse no navegador para concluir a primeira execução:"
echo -e "  ${CYAN}${BOLD}https://${SERVER_IP}:${PANEL_PORT}/setup${NC}"
echo ""
echo -e "  Logs em tempo real:   ${BOLD}docker logs -f ${CONTAINER_NAME}${NC}"
echo ""
