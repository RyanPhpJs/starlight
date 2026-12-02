# Starlight VPS Panel

Painel de gerenciamento para VPS baseado em Docker e Traefik para criar ambientes isolados, gerenciar serviços, bancos de dados, backups e desenvolver diretamente no navegador com uma **IDE baseada no VS Code**.

![Starlight VPS Panel — Página Inicial](docs/dashboard.png)

> O container do painel requer acesso ao Docker e aos dispositivos do host para gerenciar containers e detectar GPUs. Nenhum container criado pelo painel precisa de acesso root.

---

## Instalação

```bash
curl -fsSL https://raw.githubusercontent.com/RyanPhpJs/starlight/main/install.sh -o install.sh
sudo bash install.sh --port 2053
```

O instalador configura o Docker e o Traefik, instala o painel em `/opt/starlight`, separa os arquivos de usuários em `/starlight` e cria a imagem `starlight` para o dispositivo. Ao finalizar, acesse `https://<IP-DO-SERVIDOR>:2053/setup` para configurar seu usuário e senha iniciais.

---

## Recursos

### Monitoramento em Tempo Real
Acompanhe uso de CPU, memória RAM, GPU, tráfego de rede e interfaces ativas com gráficos atualizados ao vivo na página inicial.

### Workspaces Manager
Crie ambientes de trabalho isolados com rede interna própria, permitindo que serviços e bancos de dados se comuniquem entre si com facilidade.

### IDE Baseada no VS Code
Desenvolva diretamente no navegador dentro do container de cada serviço, com:
- Editor de código com destaque de sintaxe, temas e autocompletar (LSP).
- Terminal integrado rodando no container do serviço.
- Chat com LLM com múltiplas conversas, envio de arquivos abertos e ferramentas com aprovação de permissão.
- Suporte a agentes de código (ACP) executando no container.

### Serviços (Apps & Containers)
Gerencie aplicações containerizadas com console interativo ao vivo e módulos dedicados:
- **Réplicas:** execute múltiplas réplicas com balanceamento automático pelo Traefik.
- **Recursos & GPU:** configure limites e reservas de CPU, memória e acesso automático à GPU do host.
- **Domínios & Regras Traefik:** vincule domínios HTTP/HTTPS e middlewares (Rate Limit, filtro de IP com suporte a Cloudflare, Headers, Strip Prefix, Redirect HTTPS e Basic Auth).
- **Rede:** escolha exatamente quais portas do container serão expostas para o host.
- **Variáveis de Ambiente, Arquivos, Certificados SSL, Cron e Git:** gerencie toda a configuração do serviço em um só lugar.
- **Backups:** exporte, baixe, importe e restaure os arquivos do serviço.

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
