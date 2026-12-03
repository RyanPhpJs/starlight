# Starlight VPS Panel

Painel de gerenciamento para VPS baseado em Docker e Traefik para criar ambientes isolados, gerenciar serviços, bancos de dados, backups e desenvolver diretamente no navegador com uma **IDE baseada no VS Code**.

![Starlight VPS Panel — Página Inicial](docs/dashboard.png)

> O painel, o Traefik e todos os serviços rodam sob **Docker Rootless** em um usuário comum (sem root no host e sem `--privileged`), expondo apenas os dispositivos de GPU necessários para detecção de hardware.

---

## Instalação

```bash
curl -fsSL https://raw.githubusercontent.com/RyanPhpJs/starlight/main/install.sh -o install.sh
sudo bash install.sh --port 2053
```

O instalador configura o Docker Rootless e o Traefik (portas 80/443), instala o painel em `/opt/starlight`, separa os arquivos de usuários em `/starlight` e cria as imagens `starlight` e `starlight-ide` para o dispositivo. Ao finalizar, acesse `https://<IP-DO-SERVIDOR>:2053/setup` para configurar seu usuário e senha iniciais.

---

## Recursos

### Monitoramento em Tempo Real
Acompanhe uso de CPU, memória RAM, GPU, tráfego de rede e interfaces ativas com gráficos atualizados ao vivo na página inicial.

### Workspaces Manager
Crie ambientes de trabalho isolados com rede interna própria, permitindo que serviços e bancos de dados se comuniquem entre si com facilidade.

### IDE Baseada no VS Code (Starlight IDE & Theia IDE)
Desenvolva diretamente no navegador em containers isolados sob demanda por serviço, com desligamento automático por inatividade:
- **Starlight IDE (Padrão):** editor com destaque de sintaxe, temas, formatação/lint, autocompletar (LSP), Chat com LLM, suporte a agentes de código (ACP) e terminal integrado rodando em uma cópia do container do serviço.
- **Theia IDE (Opcional):** disponível nas configurações de cada serviço como alternativa baseada no Eclipse Theia, também em container isolado com terminal modificado conectado diretamente à cópia do container do serviço.

### Serviços (Apps & Containers)
Gerencie aplicações containerizadas com console interativo ao vivo e módulos dedicados:
- **Réplicas:** execute múltiplas réplicas com balanceamento automático pelo Traefik.
- **Recursos & GPU:** configure limites e reservas de CPU, memória e acesso automático à GPU do host.
- **Domínios & Regras Traefik:** vincule domínios HTTP/HTTPS e middlewares (Rate Limit, filtro de IP com suporte a Cloudflare, Headers, Strip Prefix, Redirect HTTPS e Basic Auth).
- **Rede:** escolha exatamente quais portas do container serão expostas para o host.
- **Variáveis de Ambiente, Arquivos, Certificados SSL, Cron e Git:** gerencie toda a configuração do serviço em um só lugar.
- **Backups:** exporte, baixe, importe e restaure os arquivos do serviço.
- **Webhook:** envie notificações para múltiplas URLs a partir de eventos do serviço (incluindo detecção em tempo real de início, parada, falhas e reinícios automáticos pelo socket Docker), com integração dedicada para **Discord** (Embed com editor de título, descrição com Markdown, imagem e preview ao vivo).

### Bancos de Dados
Gerencie instâncias de **PostgreSQL, MySQL, MariaDB, MongoDB e Redis** com páginas dedicadas:
- Criação, renomeação e exclusão de bancos, tabelas, colunas, tipos/enums, relações, chaves únicas e índices.
- Visualização e edição de registros com filtros avançados por coluna e valor.
- Console de consultas com suporte a `EXPLAIN` e `ANALYZE`.
- Instalador de extensões para PostgreSQL.
- Geração de dumps, restauração e importação de backups.

### Images Manager
Crie imagens Docker customizadas com Dockerfile, baixe imagens de registros externos ou importe imagens já existentes no servidor.

### Configurações Globais
- **Provedores de Backup:** configure destinos globais (Local, S3/R2/MinIO, WebDAV e SFTP) usados pelos serviços e bancos de dados.
- **Git:** defina credenciais globais do Git utilizadas nos serviços.
- **Conta do Painel:** altere o usuário e a senha de acesso ao painel.

### Segurança & Primeira Execução
- Tela de instalação inicial (`/setup`) para criar a conta administradora no primeiro acesso.
- Autenticação com criptografia forte, proteção contra ataques de temporização e limite de tentativas por IP.
