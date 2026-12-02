# Starlight VPS Panel - Imagem customizada para o dispositivo (Node 24.22.1)
FROM node:24.22.1-bookworm

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    STARLIGHT_DATA_DIR=/starlight \
    WORKSPACE_DIR=/starlight/workspaces \
    STARLIGHT_BACKUPS_DIR=/starlight/backups \
    PANEL_PORT=8300

# Utilitários do sistema necessários para:
# - Detecção de GPU (pciutils / lspci)
# - Certificados SSL (openssl)
# - Gerenciador Git (git)
# - Backups locais e SFTP (tar, gzip, openssh-client, sshpass)
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    gzip \
    openssh-client \
    openssl \
    pciutils \
    sshpass \
    tar \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/starlight

# Instala dependências aproveitando o cache de layers do Docker
COPY package.json package-lock.json ./
COPY libs ./libs
RUN npm ci || npm install

# Copia o código-fonte do painel
COPY . .

# Garante estrutura de pastas (painel em /opt/starlight e arquivos de usuários em /starlight)
RUN mkdir -p \
    /opt/starlight/conf/ssl \
    /opt/starlight/conf/traefik/dynamic \
    /opt/starlight/conf/traefik/plugins-local \
    /opt/starlight/db \
    /opt/starlight/data/lsp \
    /starlight/workspaces \
    /starlight/backups

# Compila os assets do frontend dentro da imagem starlight
RUN npm run build:client

EXPOSE 8300

# Atualiza bundles LSP no volume montado em /opt/starlight/data/lsp e inicia o painel
CMD ["sh", "-c", "node scripts/build-lsp-bundles.mjs && ./node_modules/.bin/tsx index.ts"]
