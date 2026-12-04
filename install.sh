#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Starlight VPS Panel — Script de Instalação Automatizada (Docker Rootless)
# - Cria usuário não-root dedicado (padrão: starlight) e configura Docker Rootless
#   com socket em /run/user/{uid}/docker.sock (containers enxergam root por dentro,
#   mas rodam como usuário comum no host)
# - Habilita portas 80/443 no Rootless Docker para o Traefik v3
# - Baixa o painel via repositório Git em /opt/starlight e dados em /starlight
# - Compila imagens "starlight" e "starlight-ide" (Node 24.22.1)
# - Sobe o container "starlight" SEM --privileged, expondo apenas devices de GPU
# ==============================================================================

PANEL_DIR="/opt/starlight"
USER_DATA_DIR="/starlight"
IMAGE_NAME="starlight"
IDE_IMAGE_NAME="starlight-ide"
THEIA_IMAGE_NAME="starlight-theia"
CONTAINER_NAME="starlight"
TRAEFIK_CONTAINER="traefik"
INTERNAL_NETWORK="starlight_internal"

STARLIGHT_USER="${STARLIGHT_USER:-starlight}"
STARLIGHT_REPO="${STARLIGHT_REPO:-https://github.com/RyanPhpJs/starlight.git}"
STARLIGHT_BRANCH="${STARLIGHT_BRANCH:-main}"
PANEL_PORT="${PANEL_PORT:-2053}"
SSL_DOMAIN="${SSL_DOMAIN:-}"
TRUSTED_PROXIES="${TRUSTED_PROXIES:-}"
STARLIGHT_MIGRATE_DOCKER="${STARLIGHT_MIGRATE_DOCKER:-0}"

STARLIGHT_UID=""
STARLIGHT_HOME=""
DOCKER_SOCK=""
TRAEFIK_TLS_TOKEN=""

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
  --user <usuario>    Usuário não-root do Docker Rootless (padrão: starlight)
  --repo <url>        URL do repositório Git do Starlight Panel (ou env STARLIGHT_REPO)
  --branch <branch>   Branch Git a instalar (padrão: main)
  --port <porta>           Porta HTTPS do painel (padrão: 2053)
  --ssl-domain <host>      Domínio/IP adicional para o certificado SSL autoassinado
  --trusted-proxies <list> IPs/CIDRs de proxies reversos confiáveis (ex.: 172.20.0.2)
  --migrate-docker         Confirma automaticamente a migração de Docker rootful existente
  -h, --help               Exibe esta ajuda

Exemplo:
  sudo bash install.sh --port 2053
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --user)
      STARLIGHT_USER="${2:-}"
      shift 2
      ;;
    --repo)
      STARLIGHT_REPO="${2:-}"
      shift 2
      ;;
    --branch)
      STARLIGHT_BRANCH="${2:-main}"
      shift 2
      ;;
    --port)
      PANEL_PORT="${2:-2053}"
      shift 2
      ;;
    --ssl-domain)
      SSL_DOMAIN="${2:-}"
      shift 2
      ;;
    --trusted-proxies)
      TRUSTED_PROXIES="${2:-}"
      shift 2
      ;;
    --migrate-docker)
      STARLIGHT_MIGRATE_DOCKER="1"
      shift 1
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

# 1. Verificação de root (necessário apenas no instalador para criar usuário, sysctl e pacotes)
if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  log_error "Execute o instalador como root (ex.: sudo bash install.sh). O Docker e o painel rodarão como usuário não-root (${STARLIGHT_USER})."
  exit 1
fi

if [[ -z "$STARLIGHT_USER" || "$STARLIGHT_USER" == "root" || ! "$STARLIGHT_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]]; then
  log_error "Nome de usuário inválido para Docker Rootless: '${STARLIGHT_USER}' (não pode ser root)."
  exit 1
fi

if [[ ! "$PANEL_PORT" =~ ^[0-9]+$ ]] || (( PANEL_PORT < 1 || PANEL_PORT > 65535 )); then
  log_error "Porta inválida: $PANEL_PORT (use 1–65535)."
  exit 1
fi

if [[ -z "$STARLIGHT_REPO" ]]; then
  if [[ -d "$PANEL_DIR/.git" ]]; then
    _safe_panel_dir="$(cd "$PANEL_DIR" 2>/dev/null && pwd -P || echo "${PANEL_DIR%/}")"
    STARLIGHT_REPO="$(git -c safe.directory="$_safe_panel_dir" -C "$PANEL_DIR" remote get-url origin 2>/dev/null || true)"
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

# Executa comandos como o usuário não-root com XDG_RUNTIME_DIR/DBUS/DOCKER_HOST configurados
run_as_starlight() {
  local runtime_dir="/run/user/${STARLIGHT_UID}"
  if command -v runuser >/dev/null 2>&1; then
    runuser -u "$STARLIGHT_USER" -- env \
      HOME="$STARLIGHT_HOME" \
      USER="$STARLIGHT_USER" \
      LOGNAME="$STARLIGHT_USER" \
      XDG_RUNTIME_DIR="$runtime_dir" \
      DBUS_SESSION_BUS_ADDRESS="unix:path=${runtime_dir}/bus" \
      DOCKER_HOST="unix://${DOCKER_SOCK}" \
      PATH="${STARLIGHT_HOME}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
      "$@"
  else
    su -s /bin/bash "$STARLIGHT_USER" -c '
      export HOME="$1" USER="$2" LOGNAME="$2" XDG_RUNTIME_DIR="$3"
      export DBUS_SESSION_BUS_ADDRESS="unix:path=$3/bus"
      export DOCKER_HOST="unix://$4"
      export PATH="$1/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
      shift 4
      exec "$@"
    ' -- _ "$STARLIGHT_HOME" "$STARLIGHT_USER" "$runtime_dir" "$DOCKER_SOCK" "$@"
  fi
}

rdocker() {
  run_as_starlight docker "$@"
}

echo -e "${CYAN}${BOLD}"
echo "=========================================================="
echo "     Starlight VPS Panel — Instalador (Docker Rootless)   "
echo "=========================================================="
echo -e "${NC}"
log_info "Usuário Rootless:  ${STARLIGHT_USER} (sem root no host)"
log_info "Painel:            ${PANEL_DIR}"
log_info "Arquivos usuários: ${USER_DATA_DIR}"
log_info "Repositório Git:   ${STARLIGHT_REPO} (branch: ${STARLIGHT_BRANCH})"
log_info "Imagem Docker:     ${IMAGE_NAME} (Node 24.22.1)"
log_info "Porta HTTPS:       ${PANEL_PORT}"
echo ""

# 1.5 Detectar instalação anterior / Docker rootful existente e exigir confirmação explícita
confirm_existing_installation_migration() {
  local has_rootful_docker=0
  local has_prev_panel=0
  local rootful_containers=""

  if command -v systemctl >/dev/null 2>&1; then
    if systemctl is-active --quiet docker.service 2>/dev/null || \
       systemctl is-active --quiet docker.socket 2>/dev/null || \
       systemctl is-enabled --quiet docker.service 2>/dev/null || \
       systemctl is-enabled --quiet docker.socket 2>/dev/null; then
      has_rootful_docker=1
    fi
  fi
  if [[ -S /var/run/docker.sock ]]; then
    has_rootful_docker=1
  fi

  if [[ "$has_rootful_docker" -eq 1 ]] && command -v docker >/dev/null 2>&1 && [[ -S /var/run/docker.sock ]]; then
    rootful_containers="$(DOCKER_HOST="unix:///var/run/docker.sock" docker ps -a --format '  - {{.Names}} ({{.Image}}) [{{.Status}}]' 2>/dev/null || true)"
  fi

  if [[ -d "${PANEL_DIR}" && -n "$(ls -A "${PANEL_DIR}" 2>/dev/null || true)" ]]; then
    has_prev_panel=1
  fi

  if [[ "$has_rootful_docker" -eq 0 && "$has_prev_panel" -eq 0 ]]; then
    return 0
  fi

  echo ""
  log_warn "=========================================================="
  log_warn "  INSTALAÇÃO ANTERIOR DETECTADA NESTE SERVIDOR"
  log_warn "=========================================================="
  if [[ "$has_rootful_docker" -eq 1 ]]; then
    log_warn "Foi detectado um daemon Docker tradicional (rootful) ativo/habilitado."
    log_warn "Prosseguir irá DESATIVAR 'docker.service' e 'docker.socket' do sistema"
    log_warn "para migrar a operação para Docker Rootless sob o usuário '${STARLIGHT_USER}'."
    log_warn "Containers/imagens do Docker rootful NÃO serão migrados automaticamente."
    if [[ -n "$rootful_containers" ]]; then
      echo ""
      log_warn "Containers encontrados no Docker rootful atual:"
      echo "$rootful_containers"
    fi
  fi
  if [[ "$has_prev_panel" -eq 1 ]]; then
    log_warn "Instalação anterior do painel detectada em ${PANEL_DIR}."
    log_warn "Os arquivos em conf/, db/, data/ e ${USER_DATA_DIR} serão preservados, mas o código e os containers serão atualizados."
  fi
  echo ""

  if [[ "$STARLIGHT_MIGRATE_DOCKER" == "1" ]]; then
    log_info "Migração confirmada via --migrate-docker / STARLIGHT_MIGRATE_DOCKER=1."
    return 0
  fi

  if [[ -t 0 ]]; then
    local answer=""
    read -r -p "Deseja confirmar a migração e continuar a instalação? [s/N]: " answer
    case "$answer" in
      s|S|sim|SIM|y|Y|yes|YES)
        log_ok "Migração confirmada pelo usuário."
        return 0
        ;;
      *)
        log_error "Instalação cancelada pelo usuário. O Docker existente NÃO foi alterado."
        exit 1
        ;;
    esac
  else
    log_error "Execução não-interativa detectada com Docker/instalação anterior presente."
    log_error "Para confirmar a migração e desativar o Docker rootful, execute novamente com --migrate-docker (ou STARLIGHT_MIGRATE_DOCKER=1)."
    exit 1
  fi
}

# 2. Instalar pré-requisitos do sistema (incluindo uidmap, slirp4netns, passt/pasta, dbus-user-session, setcap)
install_prerequisites() {
  log_info "Verificando dependências básicas e suporte a Docker Rootless..."
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -y >/dev/null
    apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      gnupg \
      openssl \
      uidmap \
      dbus-user-session \
      slirp4netns \
      fuse-overlayfs \
      libcap2-bin \
      systemd-container >/dev/null 2>&1 || \
    apt-get install -y --no-install-recommends \
      ca-certificates curl git gnupg openssl uidmap dbus-user-session slirp4netns fuse-overlayfs libcap2-bin >/dev/null
    # Instala 'passt' (driver pasta) quando disponível para preservação nativa de IP de origem com alta performance
    apt-get install -y --no-install-recommends passt >/dev/null 2>&1 || true
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y ca-certificates curl git openssl shadow-utils slirp4netns fuse-overlayfs libcap >/dev/null
    dnf install -y passt >/dev/null 2>&1 || true
  elif command -v yum >/dev/null 2>&1; then
    yum install -y ca-certificates curl git openssl shadow-utils slirp4netns fuse-overlayfs libcap >/dev/null
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache ca-certificates curl git openssl bash shadow-uidmap slirp4netns fuse-overlayfs libcap >/dev/null
  else
    log_warn "Gerenciador de pacotes não reconhecido; assumindo dependências já instaladas."
  fi

  for bin in curl git openssl newuidmap newgidmap; do
    if ! command -v "$bin" >/dev/null 2>&1; then
      log_error "Dependência obrigatória não encontrada: $bin"
      exit 1
    fi
  done
  log_ok "Dependências básicas e suporte a user namespaces prontos."
}

# 3. Criar/configurar usuário não-root dedicado para o Docker Rootless
ensure_starlight_user() {
  if id -u "$STARLIGHT_USER" >/dev/null 2>&1; then
    log_ok "Usuário '${STARLIGHT_USER}' já existe."
  else
    log_info "Criando usuário não-root '${STARLIGHT_USER}'..."
    useradd -m -s /bin/bash "$STARLIGHT_USER"
    log_ok "Usuário '${STARLIGHT_USER}' criado."
  fi

  STARLIGHT_UID="$(id -u "$STARLIGHT_USER")"
  STARLIGHT_HOME="$(getent passwd "$STARLIGHT_USER" | cut -d: -f6)"
  DOCKER_SOCK="/run/user/${STARLIGHT_UID}/docker.sock"

  if [[ -z "$STARLIGHT_UID" || "$STARLIGHT_UID" -eq 0 ]]; then
    log_error "UID inválido para usuário rootless: ${STARLIGHT_UID}."
    exit 1
  fi

  # Garante acesso aos grupos de GPU (DRM/ROCm/VAAPI) sem precisar de root nem --privileged
  for grp in video render; do
    if getent group "$grp" >/dev/null 2>&1; then
      usermod -aG "$grp" "$STARLIGHT_USER" >/dev/null 2>&1 || true
    fi
  done

  # Garante faixas subuid/subgid para mapeamento de UID/GID rootless
  touch /etc/subuid /etc/subgid
  if ! grep -q "^${STARLIGHT_USER}:" /etc/subuid 2>/dev/null; then
    usermod --add-subuids 100000-165535 "$STARLIGHT_USER" 2>/dev/null || \
      echo "${STARLIGHT_USER}:100000:65536" >> /etc/subuid
  fi
  if ! grep -q "^${STARLIGHT_USER}:" /etc/subgid 2>/dev/null; then
    usermod --add-subgids 100000-165535 "$STARLIGHT_USER" 2>/dev/null || \
      echo "${STARLIGHT_USER}:100000:65536" >> /etc/subgid
  fi

  log_ok "Usuário '${STARLIGHT_USER}' (UID=${STARLIGHT_UID}) pronto. Socket rootless: ${DOCKER_SOCK}"
}

# 4. Instalar Docker e configurar o daemon em modo Rootless (/run/user/{uid}/docker.sock)
install_docker_rootless() {
  if command -v docker >/dev/null 2>&1; then
    log_ok "Docker CLI já instalado: $(docker --version)"
  else
    log_info "Instalando Docker via script oficial (get.docker.com)..."
    curl -fsSL https://get.docker.com | sh
    log_ok "Docker instalado: $(docker --version)"
  fi

  if ! command -v dockerd-rootless-setuptool.sh >/dev/null 2>&1; then
    if command -v apt-get >/dev/null 2>&1; then
      apt-get install -y --no-install-recommends docker-ce-rootless-extras >/dev/null 2>&1 || true
    elif command -v dnf >/dev/null 2>&1; then
      dnf install -y docker-ce-rootless-extras >/dev/null 2>&1 || true
    fi
  fi

  # Desativa daemon Docker rootful (somente após confirmação em confirm_existing_installation_migration)
  if command -v systemctl >/dev/null 2>&1; then
    if systemctl is-active --quiet docker.service 2>/dev/null || \
       systemctl is-active --quiet docker.socket 2>/dev/null || \
       systemctl is-enabled --quiet docker.service 2>/dev/null || \
       systemctl is-enabled --quiet docker.socket 2>/dev/null; then
      log_info "Desativando daemon Docker rootful conforme confirmado..."
      systemctl disable --now docker.service docker.socket >/dev/null 2>&1 || true
    fi
  fi

  # Permite portas 80 e 443 no Docker Rootless (para o Traefik) via sysctl
  # (NÃO usar setcap cap_net_bind_service no rootlesskit: capabilities no binário tornam /proc/self/exe
  # inacessível dentro do user namespace e causam "fork/exec /proc/self/exe: permission denied")
  log_info "Configurando sysctl para liberar portas 80/443 no Docker Rootless (Traefik)..."
  cat > /etc/sysctl.d/99-starlight-rootless.conf <<EOF
# Permite que o Docker Rootless (Traefik) faça bind nas portas 80 e 443
net.ipv4.ip_unprivileged_port_start=80
EOF
  sysctl --system >/dev/null 2>&1 || sysctl -w net.ipv4.ip_unprivileged_port_start=80 >/dev/null 2>&1 || true

  # Remove eventual setcap antigo no rootlesskit (evita conflito com /proc/self/exe e AppArmor userns),
  # aplica perfil AppArmor (Ubuntu 24.04+) e valida `rootlesskit true` na prática com fallback seguro.
  configure_rootlesskit_runtime() {
    local candidates=()
    local cmd_rk
    cmd_rk="$(command -v rootlesskit 2>/dev/null || true)"
    [[ -n "$cmd_rk" ]] && candidates+=("$cmd_rk")
    candidates+=("/usr/bin/rootlesskit" "${STARLIGHT_HOME}/bin/rootlesskit")

    local seen=" "
    local loaded_any=0
    local primary_rk=""
    local rk_raw rk_bin aa_name aa_file
    for rk_raw in "${candidates[@]}"; do
      [[ -x "$rk_raw" ]] || continue
      rk_bin="$(readlink -f "$rk_raw" 2>/dev/null || echo "$rk_raw")"
      [[ "$seen" == *" ${rk_bin} "* ]] && continue
      seen="${seen}${rk_bin} "
      [[ -z "$primary_rk" ]] && primary_rk="$rk_bin"

      # Remove file capabilities que bloqueiam fork/exec /proc/self/exe no userns
      if command -v setcap >/dev/null 2>&1; then
        setcap -r "$rk_bin" >/dev/null 2>&1 || true
      fi

      if [[ -d /etc/apparmor.d ]]; then
        mkdir -p /etc/apparmor.d/local
        aa_name="$(echo "$rk_bin" | sed -e 's@^/@@' -e 's@/@.@g')"
        aa_file="/etc/apparmor.d/${aa_name}"
        cat > "$aa_file" <<EOF
# ref: https://ubuntu.com/blog/ubuntu-23-10-restricted-unprivileged-user-namespaces
abi <abi/4.0>,
include <tunables/global>

${rk_bin} flags=(unconfined) {
  userns,

  include if exists <local/${aa_name}>
}
EOF
        if command -v apparmor_parser >/dev/null 2>&1; then
          if apparmor_parser -r "$aa_file" 2>/dev/null; then
            loaded_any=1
            log_ok "Perfil AppArmor para rootlesskit carregado (${aa_file})."
          else
            log_warn "apparmor_parser falhou ao carregar ${aa_file}; tentando via systemctl/fallback."
          fi
        fi
      fi
    done

    if [[ "$loaded_any" -eq 1 ]] && command -v systemctl >/dev/null 2>&1; then
      systemctl restart apparmor.service >/dev/null 2>&1 || true
    fi

    # Garante limite de user namespaces habilitado no kernel
    if [[ -r /proc/sys/user/max_user_namespaces ]]; then
      local max_un
      max_un="$(cat /proc/sys/user/max_user_namespaces 2>/dev/null || echo 1)"
      if [[ "$max_un" == "0" ]]; then
        log_warn "user.max_user_namespaces=0 detectado — habilitando user namespaces..."
        grep -q '^user.max_user_namespaces=' /etc/sysctl.d/99-starlight-rootless.conf 2>/dev/null || \
          echo "user.max_user_namespaces=28633" >> /etc/sysctl.d/99-starlight-rootless.conf
        sysctl -w user.max_user_namespaces=28633 >/dev/null 2>&1 || true
      fi
    fi

    # Testa na prática se rootlesskit consegue criar userns como o usuário não-root
    if [[ -n "$primary_rk" ]]; then
      if run_as_starlight "$primary_rk" true >/dev/null 2>&1; then
        log_ok "Teste prático de RootlessKit (${primary_rk}) passou com sucesso."
        return 0
      fi

      # Se ainda falhou e kernel.apparmor_restrict_unprivileged_userns=1 está ativo,
      # desativa a restrição via sysctl para destravar o Docker Rootless no Ubuntu 24.04+
      if [[ -r /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]] && \
         [[ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" == "1" ]]; then
        log_warn "RootlessKit ainda bloqueado por kernel.apparmor_restrict_unprivileged_userns=1. Aplicando sysctl kernel.apparmor_restrict_unprivileged_userns=0..."
        grep -q '^kernel.apparmor_restrict_unprivileged_userns=' /etc/sysctl.d/99-starlight-rootless.conf 2>/dev/null || \
          echo "kernel.apparmor_restrict_unprivileged_userns=0" >> /etc/sysctl.d/99-starlight-rootless.conf
        sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 >/dev/null 2>&1 || true
      fi

      if run_as_starlight "$primary_rk" true >/dev/null 2>&1; then
        log_ok "RootlessKit validado com sucesso após ajuste de sysctl."
      else
        log_warn "Diagnóstico RootlessKit (falha ao executar '${primary_rk} true' como '${STARLIGHT_USER}'):"
        log_warn "  getcap: $(getcap "$primary_rk" 2>/dev/null || echo 'nenhum')"
        log_warn "  apparmor_restrict_unprivileged_userns: $(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 'N/A')"
        log_warn "  max_user_namespaces: $(cat /proc/sys/user/max_user_namespaces 2>/dev/null || echo 'N/A')"
        run_as_starlight "$primary_rk" true || true
      fi
    fi
  }

  configure_rootlesskit_runtime

  # Habilita lingering do systemd para manter o Docker Rootless ativo após logout/reboot
  if command -v loginctl >/dev/null 2>&1; then
    loginctl enable-linger "$STARLIGHT_USER" >/dev/null 2>&1 || true
  fi
  if command -v systemctl >/dev/null 2>&1; then
    systemctl start "user@${STARLIGHT_UID}.service" >/dev/null 2>&1 || true
  fi

  local runtime_dir="/run/user/${STARLIGHT_UID}"
  local bus_tries=0
  until [[ -S "${runtime_dir}/bus" ]]; do
    bus_tries=$((bus_tries + 1))
    if (( bus_tries > 15 )); then
      break
    fi
    sleep 1
  done

  # Executa dockerd-rootless-setuptool.sh como usuário não-root
  if [[ ! -f "${STARLIGHT_HOME}/.config/systemd/user/docker.service" ]]; then
    log_info "Inicializando Docker Rootless para '${STARLIGHT_USER}'..."
    if command -v dockerd-rootless-setuptool.sh >/dev/null 2>&1; then
      run_as_starlight dockerd-rootless-setuptool.sh install
    else
      run_as_starlight bash -c 'curl -fsSL https://get.docker.com/rootless | sh'
    fi
  fi

  # Garante AppArmor e ausência de setcap caso o instalador tenha baixado rootlesskit em ~/bin
  configure_rootlesskit_runtime

  # Garante DOCKER_HOST persistido no perfil do usuário starlight
  local bashrc="${STARLIGHT_HOME}/.bashrc"
  touch "$bashrc"
  if ! grep -q "DOCKER_HOST=unix:///run/user/${STARLIGHT_UID}/docker.sock" "$bashrc" 2>/dev/null; then
    cat >> "$bashrc" <<EOF

# Starlight Panel (Docker Rootless)
export XDG_RUNTIME_DIR=/run/user/${STARLIGHT_UID}
export DOCKER_HOST=unix:///run/user/${STARLIGHT_UID}/docker.sock
EOF
    chown "${STARLIGHT_USER}:${STARLIGHT_USER}" "$bashrc"
  fi

  # Desativa userland-proxy no daemon Rootless para preservar o IP real de origem em TCP
  local docker_cfg_dir="${STARLIGHT_HOME}/.config/docker"
  local docker_daemon_json="${docker_cfg_dir}/daemon.json"
  mkdir -p "$docker_cfg_dir"
  if [[ ! -f "$docker_daemon_json" ]]; then
    cat > "$docker_daemon_json" <<EOF
{
  "userland-proxy": false
}
EOF
  elif ! grep -q '"userland-proxy"' "$docker_daemon_json" 2>/dev/null; then
    sed -i 's/^{/{\n  "userland-proxy": false,/' "$docker_daemon_json" 2>/dev/null || true
  fi
  chown -R "${STARLIGHT_USER}:${STARLIGHT_USER}" "$docker_cfg_dir"

  # Configura RootlessKit com slirp4netns para:
  # 1) PRESERVAR o IP real de origem dos visitantes em todas as portas TCP (80, 443 e PANEL_PORT)
  # 2) Publicar 80/443 no namespace de rede do RootlessKit para o Traefik rodar em `--network host`
  #    sem precisar ser conectado em cada rede `ws_*` dos serviços.
  local override_dir="${STARLIGHT_HOME}/.config/systemd/user/docker.service.d"
  local override_file="${override_dir}/override.conf"
  mkdir -p "$override_dir"
  cat > "$override_file" <<EOF
[Service]
# Mantém dockerd e bridges no mesmo netns do RootlessKit (detach-netns=false) para o Traefik em
# --network host alcançar diretamente os IPs de todos os containers sem entrar em cada rede ws_*,
# preservando o IP real de origem e publicando 80/443 via slirp4netns.
# Desabilita o mount-sandbox do slirp4netns (mantendo seccomp ativo) porque ele cria um rootfs
# sem /var, quebrando symlinks /etc/resolv.conf -> /var/run/systemd/resolve/resolv.conf e
# causando i/o timeout no DNS interno 10.0.2.3:53.
Environment="DOCKERD_ROOTLESS_ROOTLESSKIT_DETACH_NETNS=false"
Environment="DOCKERD_ROOTLESS_ROOTLESSKIT_NET=slirp4netns"
Environment="DOCKERD_ROOTLESS_ROOTLESSKIT_PORT_DRIVER=slirp4netns"
Environment="DOCKERD_ROOTLESS_ROOTLESSKIT_SLIRP4NETNS_SANDBOX=false"
Environment="DOCKERD_ROOTLESS_ROOTLESSKIT_FLAGS=-p 0.0.0.0:80:80/tcp -p 0.0.0.0:443:443/tcp"
EOF
  log_ok "RootlessKit configurado com slirp4netns (preservação de IP real + portas 80/443 para Traefik --network host)."
  chown -R "${STARLIGHT_USER}:${STARLIGHT_USER}" "${STARLIGHT_HOME}/.config/systemd"

  # Habilita e reinicia o serviço systemd --user do Docker Rootless para aplicar o override
  run_as_starlight systemctl --user daemon-reload >/dev/null 2>&1 || true
  run_as_starlight systemctl --user enable docker.service >/dev/null 2>&1 || true
  run_as_starlight systemctl --user restart docker.service >/dev/null 2>&1 || \
    run_as_starlight systemctl --user start docker.service >/dev/null 2>&1 || true

  local tries=0
  until [[ -S "$DOCKER_SOCK" ]] && rdocker info >/dev/null 2>&1; do
    tries=$((tries + 1))
    if (( tries > 25 )); then
      log_error "O daemon Docker Rootless não respondeu em ${DOCKER_SOCK}."
      run_as_starlight journalctl --user -u docker.service -n 30 --no-pager 2>/dev/null || true
      exit 1
    fi
    sleep 1
  done

  log_ok "Docker Rootless ativo em ${DOCKER_SOCK} (usuário: ${STARLIGHT_USER}, UID=${STARLIGHT_UID})."
}

# 5. Baixar/atualizar o código do painel via Git em /opt/starlight
sync_panel_repository() {
  log_info "Preparando diretórios ${PANEL_DIR} e ${USER_DATA_DIR}..."
  mkdir -p \
    "${USER_DATA_DIR}/workspaces" \
    "${USER_DATA_DIR}/backups"

  if [[ -d "${PANEL_DIR}/.git" ]]; then
    log_info "Repositório Git já existe em ${PANEL_DIR}. Atualizando branch '${STARLIGHT_BRANCH}'..."
    local safe_panel_dir
    safe_panel_dir="$(cd "$PANEL_DIR" 2>/dev/null && pwd -P || echo "${PANEL_DIR%/}")"
    git -c safe.directory="$safe_panel_dir" -C "$PANEL_DIR" remote set-url origin "$STARLIGHT_REPO"
    git -c safe.directory="$safe_panel_dir" -C "$PANEL_DIR" fetch origin "$STARLIGHT_BRANCH"
    git -c safe.directory="$safe_panel_dir" -C "$PANEL_DIR" checkout "$STARLIGHT_BRANCH"
    git -c safe.directory="$safe_panel_dir" -C "$PANEL_DIR" pull --ff-only origin "$STARLIGHT_BRANCH" \
      || git -c safe.directory="$safe_panel_dir" -C "$PANEL_DIR" reset --hard "origin/${STARLIGHT_BRANCH}"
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
    "${PANEL_DIR}/data/lsp" \
    "${PANEL_DIR}/data/ide-themes" \
    "${PANEL_DIR}/data/ide-sockets" \
    "${PANEL_DIR}/data/certs" \
    "${PANEL_DIR}/data/git-staging"

  log_ok "Código do painel pronto em ${PANEL_DIR}."
}

# 6. Configurar SSL autoassinado, conf/panel.json inicial e permissões para o usuário rootless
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
    TRAEFIK_TLS_TOKEN="$(openssl rand -hex 32)"
    cat > "$conf_path" <<EOF
{
  "PANEL_PORT": ${PANEL_PORT},
  "SSL_KEY": "conf/ssl/key.pem",
  "SSL_CERT": "conf/ssl/cert.pem",
  "PANEL_SESSION_SECRET": "${session_secret}",
  "TRAEFIK_TLS_TOKEN": "${TRAEFIK_TLS_TOKEN}"
}
EOF
    chmod 600 "$conf_path"
    log_ok "Configuração inicial criada em ${conf_path}."
  else
    log_ok "${conf_path} já existe — preservando credenciais e configurações atuais."
    TRAEFIK_TLS_TOKEN="$(sed -n 's/.*"TRAEFIK_TLS_TOKEN"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$conf_path" | head -n 1 || true)"
    if [[ -z "$TRAEFIK_TLS_TOKEN" ]]; then
      TRAEFIK_TLS_TOKEN="$(openssl rand -hex 32)"
    fi
  fi

  # Transfere propriedade para o usuário rootless (no host: starlight; dentro do container: root)
  chown -R "${STARLIGHT_USER}:${STARLIGHT_USER}" "$PANEL_DIR" "$USER_DATA_DIR"
  log_ok "Permissões aplicadas para o usuário rootless '${STARLIGHT_USER}' em ${PANEL_DIR} e ${USER_DATA_DIR}."
}

# 7. Instalar e iniciar Traefik v3 no Docker Rootless com portas 80 e 443
setup_traefik() {
  if ! rdocker network inspect "$INTERNAL_NETWORK" >/dev/null 2>&1; then
    log_info "Criando rede interna Docker '${INTERNAL_NETWORK}'..."
    rdocker network create "$INTERNAL_NETWORK" >/dev/null
  fi

  log_info "Baixando imagem oficial traefik:v3 no Docker Rootless..."
  rdocker pull traefik:v3 >/dev/null

  if rdocker ps -a --format '{{.Names}}' | grep -qx "$TRAEFIK_CONTAINER"; then
    log_info "Recriando container ${TRAEFIK_CONTAINER} com os volumes de ${PANEL_DIR}..."
    rdocker rm -f "$TRAEFIK_CONTAINER" >/dev/null 2>&1 || true
  fi

  # Com userland-proxy=false no Docker Rootless, 127.0.0.1:<PANEL_PORT> dentro do netns do
  # RootlessKit não sofre DNAT; usamos o IP direto do container do painel na rede interna
  # (alcançável diretamente pelo Traefik em --network host) com fallback para tap0 (10.0.2.100).
  local panel_endpoint_host
  panel_endpoint_host="$(rdocker inspect -f "{{with index .NetworkSettings.Networks \"${INTERNAL_NETWORK}\"}}{{.IPAddress}}{{end}}" "$CONTAINER_NAME" 2>/dev/null || true)"
  if [[ -z "$panel_endpoint_host" ]]; then
    panel_endpoint_host="10.0.2.100"
  fi

  local traefik_args=(
    --providers.docker=true
    --providers.docker.exposedbydefault=false
    --providers.http=true
    "--providers.http.endpoint=https://${panel_endpoint_host}:${PANEL_PORT}/_internal/traefik/tls"
    "--providers.http.headers.X-Starlight-Traefik-Token=${TRAEFIK_TLS_TOKEN}"
    --providers.http.pollinterval=5s
    --providers.http.tls.insecureskipverify=true
    --entrypoints.web.address=:80
    --entrypoints.websecure.address=:443
  )

  if [[ -f "${PANEL_DIR}/conf/traefik/plugins-local/src/github.com/starlight-panel/cloudflare-ip-allowlist/cloudflare_ip_allowlist.go" ]]; then
    traefik_args+=(
      --experimental.localPlugins.cloudflareipallowlist.moduleName=github.com/starlight-panel/cloudflare-ip-allowlist
    )
  fi

  # Traefik roda em --network host dentro do namespace do RootlessKit:
  # - Alcança diretamente os IPs das bridges de todos os containers (sem precisar gerenciar múltiplas networks ws_*)
  # - Recebe tráfego externo nas portas 80/443 via RootlessKit (slirp4netns preservando IP real do visitante)
  rdocker run -d \
    --name "$TRAEFIK_CONTAINER" \
    --restart unless-stopped \
    --network host \
    --cap-drop=ALL \
    --cap-add=NET_BIND_SERVICE \
    --security-opt=no-new-privileges:true \
    -v "${DOCKER_SOCK}:/var/run/docker.sock:ro" \
    -v "${PANEL_DIR}/conf/traefik/plugins-local:/plugins-local:ro" \
    traefik:v3 \
    "${traefik_args[@]}" >/dev/null

  log_ok "Traefik iniciado em modo --network host no Docker Rootless (80/443 via RootlessKit slirp4netns, 100% labels + HTTP Provider TLS)."
}

# 8. Construir imagens Docker customizadas "starlight" e "starlight-ide" (Node 24.22.1)
build_panel_image() {
  log_info "Construindo imagem Docker '${IMAGE_NAME}' (Node 24.22.1) no Docker Rootless..."
  rdocker build --pull -t "$IMAGE_NAME" "$PANEL_DIR"
  log_ok "Imagem '${IMAGE_NAME}' criada com sucesso."

  if [[ -f "${PANEL_DIR}/Dockerfile.ide" ]]; then
    log_info "Construindo imagem Docker isolada da IDE '${IDE_IMAGE_NAME}'..."
    rdocker build -f "${PANEL_DIR}/Dockerfile.ide" -t "$IDE_IMAGE_NAME" "$PANEL_DIR"
    log_ok "Imagem '${IDE_IMAGE_NAME}' criada com sucesso."
  fi

  if [[ -f "${PANEL_DIR}/Dockerfile.theia" ]]; then
    log_info "Construindo imagem Docker isolada Theia '${THEIA_IMAGE_NAME}'..."
    rdocker build -f "${PANEL_DIR}/Dockerfile.theia" -t "$THEIA_IMAGE_NAME" "$PANEL_DIR"
    log_ok "Imagem '${THEIA_IMAGE_NAME}' criada com sucesso."
  fi
}

# 9. Iniciar container do painel SEM --privileged, expondo apenas devices de GPU e socket rootless
start_panel_container() {
  if ! rdocker network inspect "$INTERNAL_NETWORK" >/dev/null 2>&1; then
    log_info "Criando rede interna Docker '${INTERNAL_NETWORK}'..."
    rdocker network create "$INTERNAL_NETWORK" >/dev/null
  fi

  if rdocker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER_NAME"; then
    log_info "Removendo container anterior '${CONTAINER_NAME}'..."
    rdocker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  fi

  local docker_args=(
    -d
    --name "$CONTAINER_NAME"
    --restart unless-stopped
    --network "$INTERNAL_NETWORK"
    -p "${PANEL_PORT}:${PANEL_PORT}"
    --init
    --cap-drop=ALL
    --security-opt=no-new-privileges:true
    -e "NODE_ENV=production"
    -e "DOCKER_SOCKET=${DOCKER_SOCK}"
    -e "STARLIGHT_PANEL_NETWORK=${INTERNAL_NETWORK}"
    -e "STARLIGHT_PANEL_CONTAINER=${CONTAINER_NAME}"
    -e "TRAEFIK_TLS_TOKEN=${TRAEFIK_TLS_TOKEN}"
    -e "STARLIGHT_DATA_DIR=${USER_DATA_DIR}"
    -e "WORKSPACE_DIR=${USER_DATA_DIR}/workspaces"
    -e "STARLIGHT_BACKUPS_DIR=${USER_DATA_DIR}/backups"
    -e "STARLIGHT_IDE_IMAGE=${IDE_IMAGE_NAME}"
    -e "STARLIGHT_THEIA_IMAGE=${THEIA_IMAGE_NAME}"
    -e "PANEL_PORT=${PANEL_PORT}"
    -e "TRUSTED_PROXIES=${TRUSTED_PROXIES}"
    -v "${DOCKER_SOCK}:${DOCKER_SOCK}"
    -v "${PANEL_DIR}/conf:${PANEL_DIR}/conf"
    -v "${PANEL_DIR}/db:${PANEL_DIR}/db"
    -v "${PANEL_DIR}/data:${PANEL_DIR}/data"
    -v "${USER_DATA_DIR}:${USER_DATA_DIR}"
    -v /sys:/sys:ro
  )

  # Expõe exclusivamente os devices de GPU presentes no host (sem --privileged e sem montar /dev inteiro)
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

  # Habilita --gpus all automaticamente caso NVIDIA Container Runtime esteja configurado no Docker Rootless
  if rdocker info --format '{{json .Runtimes}}' 2>/dev/null | grep -qi 'nvidia'; then
    log_info "NVIDIA Container Runtime detectado — habilitando --gpus all."
    docker_args+=(--gpus all)
  fi

  log_info "Iniciando container '${CONTAINER_NAME}' (sem --privileged, Docker Rootless)..."
  rdocker run "${docker_args[@]}" "$IMAGE_NAME" >/dev/null

  sleep 2
  if ! rdocker ps --format '{{.Names}}' | grep -qx "$CONTAINER_NAME"; then
    log_error "O container '${CONTAINER_NAME}' não permaneceu em execução. Logs:"
    rdocker logs --tail 40 "$CONTAINER_NAME" || true
    exit 1
  fi
  log_ok "Container '${CONTAINER_NAME}' em execução (sem privilégios, usuário rootless '${STARLIGHT_USER}')!"
}

confirm_existing_installation_migration
install_prerequisites
ensure_starlight_user
install_docker_rootless
sync_panel_repository
configure_panel_files
build_panel_image
start_panel_container
setup_traefik

SERVER_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || echo '127.0.0.1')"

echo ""
echo -e "${GREEN}${BOLD}==========================================================${NC}"
echo -e "${GREEN}${BOLD}  Starlight VPS Panel instalado com sucesso (Rootless)!   ${NC}"
echo -e "${GREEN}${BOLD}==========================================================${NC}"
echo -e "  Usuário Rootless:     ${BOLD}${STARLIGHT_USER}${NC} (UID=${STARLIGHT_UID})"
echo -e "  Socket Docker:        ${BOLD}${DOCKER_SOCK}${NC}"
echo -e "  Painel (Instalação):  ${BOLD}${PANEL_DIR}${NC}"
echo -e "  Dados dos Usuários:   ${BOLD}${USER_DATA_DIR}${NC}"
echo -e "  Imagem construída:    ${BOLD}${IMAGE_NAME}${NC} (node:24.22.1-bookworm, sem --privileged)"
echo -e "  Containers ativos:    ${BOLD}${TRAEFIK_CONTAINER}${NC} (80/443), ${BOLD}${CONTAINER_NAME}${NC} (${PANEL_PORT})"
echo ""
echo -e "  Acesse no navegador para concluir a primeira execução:"
echo -e "  ${CYAN}${BOLD}https://${SERVER_IP}:${PANEL_PORT}/setup${NC}"
echo ""
echo -e "  Comandos Docker (como usuário rootless):"
echo -e "  ${BOLD}sudo -u ${STARLIGHT_USER} DOCKER_HOST=unix://${DOCKER_SOCK} docker ps${NC}"
echo -e "  ${BOLD}sudo -u ${STARLIGHT_USER} DOCKER_HOST=unix://${DOCKER_SOCK} docker logs -f ${CONTAINER_NAME}${NC}"
echo ""
