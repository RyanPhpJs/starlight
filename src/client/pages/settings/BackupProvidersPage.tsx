import React, { useState } from "react";
import { api, isAbortError } from "../../lib/api";
import { Page } from "../../lib/page";
import type { ApiEnvelope } from "../workspaces/types";
import {
  providerDestinationSummary,
  providerTypeLabel,
  SettingsModuleHeader,
  type BackupProviderPublic,
  type BackupProviderType,
} from "./types";

interface ProviderFormState {
  id: string | null;
  name: string;
  type: BackupProviderType;
  isDefault: boolean;
  localDir: string;
  s3Endpoint: string;
  s3Region: string;
  s3Bucket: string;
  s3Prefix: string;
  s3AccessKeyId: string;
  s3SecretAccessKey: string;
  s3ForcePathStyle: boolean;
  webdavUrl: string;
  webdavUsername: string;
  webdavPassword: string;
  webdavBasePath: string;
  sftpHost: string;
  sftpPort: string;
  sftpUsername: string;
  sftpPassword: string;
  sftpRemoteDir: string;
  sftpHostKey: string;
}

function emptyForm(): ProviderFormState {
  return {
    id: null,
    name: "",
    type: "s3",
    isDefault: false,
    localDir: "/server/panel/data/backups",
    s3Endpoint: "https://s3.amazonaws.com",
    s3Region: "us-east-1",
    s3Bucket: "",
    s3Prefix: "starlight-backups",
    s3AccessKeyId: "",
    s3SecretAccessKey: "",
    s3ForcePathStyle: true,
    webdavUrl: "",
    webdavUsername: "",
    webdavPassword: "",
    webdavBasePath: "starlight-backups",
    sftpHost: "",
    sftpPort: "22",
    sftpUsername: "",
    sftpPassword: "",
    sftpRemoteDir: "/backups",
    sftpHostKey: "",
  };
}

function formFromProvider(p: BackupProviderPublic): ProviderFormState {
  return {
    id: p.id,
    name: p.name,
    type: p.type,
    isDefault: p.isDefault,
    localDir: p.localDir || "/server/panel/data/backups",
    s3Endpoint: p.s3Endpoint || "https://s3.amazonaws.com",
    s3Region: p.s3Region || "us-east-1",
    s3Bucket: p.s3Bucket || "",
    s3Prefix: p.s3Prefix || "",
    s3AccessKeyId: p.s3AccessKeyId || "",
    s3SecretAccessKey: "",
    s3ForcePathStyle: p.s3ForcePathStyle !== false,
    webdavUrl: p.webdavUrl || "",
    webdavUsername: p.webdavUsername || "",
    webdavPassword: "",
    webdavBasePath: p.webdavBasePath || "",
    sftpHost: p.sftpHost || "",
    sftpPort: String(p.sftpPort || 22),
    sftpUsername: p.sftpUsername || "",
    sftpPassword: "",
    sftpRemoteDir: p.sftpRemoteDir || "/backups",
    sftpHostKey: p.sftpHostKey || "",
  };
}

function BackupProvidersView(props: {
  initialProviders: BackupProviderPublic[];
  initialError: string | null;
}) {
  const [providers, setProviders] = useState<BackupProviderPublic[]>(props.initialProviders);
  const [form, setForm] = useState<ProviderFormState>(emptyForm());
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(props.initialError);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  function updateField<K extends keyof ProviderFormState>(key: K, value: ProviderFormState[K]) {
    setForm(function (prev) {
      return { ...prev, [key]: value };
    });
  }

  function startCreate() {
    setForm(emptyForm());
    setShowForm(true);
    setError(null);
    setInfoMsg(null);
  }

  function startEdit(p: BackupProviderPublic) {
    setForm(formFromProvider(p));
    setShowForm(true);
    setError(null);
    setInfoMsg(null);
  }

  function handleSave(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setInfoMsg(null);

    var payload: Record<string, unknown> = {
      name: form.name.trim(),
      type: form.type,
      isDefault: form.isDefault,
    };

    if (form.type === "local") {
      payload.localDir = form.localDir.trim();
    } else if (form.type === "s3") {
      payload.s3Endpoint = form.s3Endpoint.trim();
      payload.s3Region = form.s3Region.trim();
      payload.s3Bucket = form.s3Bucket.trim();
      payload.s3Prefix = form.s3Prefix.trim();
      payload.s3AccessKeyId = form.s3AccessKeyId.trim();
      if (form.s3SecretAccessKey.trim()) {
        payload.s3SecretAccessKey = form.s3SecretAccessKey.trim();
      }
      payload.s3ForcePathStyle = form.s3ForcePathStyle;
    } else if (form.type === "webdav") {
      payload.webdavUrl = form.webdavUrl.trim();
      payload.webdavUsername = form.webdavUsername.trim();
      if (form.webdavPassword) {
        payload.webdavPassword = form.webdavPassword;
      }
      payload.webdavBasePath = form.webdavBasePath.trim();
    } else if (form.type === "sftp") {
      payload.sftpHost = form.sftpHost.trim();
      payload.sftpPort = Number(form.sftpPort) || 22;
      payload.sftpUsername = form.sftpUsername.trim();
      if (form.sftpPassword) {
        payload.sftpPassword = form.sftpPassword;
      }
      payload.sftpRemoteDir = form.sftpRemoteDir.trim();
      payload.sftpHostKey = form.sftpHostKey.trim();
    }

    var req = form.id
      ? api.put<ApiEnvelope<{ providers: BackupProviderPublic[] }>>("/settings/backups", {
          ...payload,
          id: form.id,
        })
      : api.post<ApiEnvelope<{ providers: BackupProviderPublic[] }>>("/settings/backups", {
          ...payload,
          action: "create",
        });

    req
      .then(function (res) {
        if (res && res.data && Array.isArray(res.data.providers)) {
          setProviders(res.data.providers);
        }
        setInfoMsg(
          form.id
            ? "Provedor de backup atualizado com sucesso."
            : "Provedor de backup adicionado com sucesso."
        );
        setShowForm(false);
        setForm(emptyForm());
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao salvar provedor de backup.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  function handleSetDefault(id: string) {
    setBusy(true);
    setError(null);
    setInfoMsg(null);
    api
      .post<ApiEnvelope<{ providers: BackupProviderPublic[] }>>("/settings/backups", {
        action: "setDefault",
        id: id,
      })
      .then(function (res) {
        if (res && res.data && Array.isArray(res.data.providers)) {
          setProviders(res.data.providers);
        }
        setInfoMsg("Provedor padrão atualizado.");
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao definir provedor padrão.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  function handleTest(id: string) {
    setTestingId(id);
    setError(null);
    setInfoMsg(null);
    api
      .post<ApiEnvelope<{ ok: boolean; message: string }>>("/settings/backups", {
        action: "test",
        id: id,
      })
      .then(function (res) {
        setInfoMsg(
          res && res.data && res.data.message
            ? res.data.message
            : "Conexão verificada com sucesso."
        );
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Falha ao testar conexão com o provedor.");
      })
      .then(function () {
        setTestingId(null);
      });
  }

  function handleDelete(id: string) {
    setBusy(true);
    setError(null);
    setInfoMsg(null);
    api
      .delete<ApiEnvelope<{ providers: BackupProviderPublic[] }>>("/settings/backups", {
        id: id,
      })
      .then(function (res) {
        if (res && res.data && Array.isArray(res.data.providers)) {
          setProviders(res.data.providers);
        }
        setConfirmDeleteId(null);
        setInfoMsg("Provedor removido.");
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao remover provedor.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  var editingProvider = form.id
    ? providers.find(function (p) {
        return p.id === form.id;
      }) || null
    : null;

  return (
    <div>
      <SettingsModuleHeader
        title="Provedores de Backup"
        subtitle="Defina destinos globais usados para exportar arquivos de serviços e dumps de bancos de dados."
      />

      {error ? (
        <div className="alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {infoMsg ? (
        <div className="alert-success" role="status">
          {infoMsg}
        </div>
      ) : null}

      <div className="panel-card">
        <div className="module-header clearfix">
          <div className="dbm-head-left">
            <h2 className="module-title">Destinos Configurados ({providers.length})</h2>
            <p className="module-desc">
              Todos os serviços e bancos podem salvar backups em qualquer provedor listado abaixo.
            </p>
          </div>
          <div className="dbm-toolbar-right">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={function () {
                if (showForm && !form.id) {
                  setShowForm(false);
                } else {
                  startCreate();
                }
              }}
            >
              {showForm && !form.id ? "Fechar Formulário" : "+ Novo Provedor"}
            </button>
          </div>
        </div>

        {showForm ? (
          <form className="dbm-inline-editor" onSubmit={handleSave}>
            <h3 className="dbm-editor-title">
              {form.id ? "Editar Provedor de Backup" : "Adicionar Provedor de Backup"}
            </h3>

            <div className="row clearfix">
              <div className="col-2">
                <div className="form-group">
                  <label className="form-label">Nome do Provedor</label>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="Ex.: Cloudflare R2 Produção"
                    value={form.name}
                    onChange={function (e) {
                      updateField("name", e.target.value);
                    }}
                    required
                    disabled={busy}
                  />
                </div>
              </div>
              <div className="col-2">
                <div className="form-group">
                  <label className="form-label">Tipo de Armazenamento</label>
                  <select
                    className="form-input"
                    value={form.type}
                    onChange={function (e) {
                      updateField("type", e.target.value as BackupProviderType);
                    }}
                    disabled={busy}
                  >
                    <option value="local">Local (Diretório no Servidor)</option>
                    <option value="s3">S3 Compatível (AWS S3, Cloudflare R2, MinIO, Backblaze B2)</option>
                    <option value="webdav">WebDAV (Nextcloud, OwnCloud, Storage Box)</option>
                    <option value="sftp">SFTP (Servidor Remoto SSH)</option>
                  </select>
                </div>
              </div>
            </div>

            {form.type === "local" ? (
              <div className="form-group">
                <label className="form-label">Diretório Absoluto no Host</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder="/server/panel/data/backups"
                  value={form.localDir}
                  onChange={function (e) {
                    updateField("localDir", e.target.value);
                  }}
                  required
                  disabled={busy}
                />
              </div>
            ) : null}

            {form.type === "s3" ? (
              <div>
                <div className="row clearfix">
                  <div className="col-2">
                    <div className="form-group">
                      <label className="form-label">Endpoint S3</label>
                      <input
                        type="text"
                        className="form-input"
                        placeholder="https://s3.amazonaws.com ou https://<account>.r2.cloudflarestorage.com"
                        value={form.s3Endpoint}
                        onChange={function (e) {
                          updateField("s3Endpoint", e.target.value);
                        }}
                        required
                        disabled={busy}
                      />
                    </div>
                  </div>
                  <div className="col-2">
                    <div className="form-group">
                      <label className="form-label">Região</label>
                      <input
                        type="text"
                        className="form-input"
                        placeholder="us-east-1 (ou auto para R2)"
                        value={form.s3Region}
                        onChange={function (e) {
                          updateField("s3Region", e.target.value);
                        }}
                        disabled={busy}
                      />
                    </div>
                  </div>
                </div>

                <div className="row clearfix">
                  <div className="col-2">
                    <div className="form-group">
                      <label className="form-label">Bucket</label>
                      <input
                        type="text"
                        className="form-input"
                        placeholder="meu-bucket-backups"
                        value={form.s3Bucket}
                        onChange={function (e) {
                          updateField("s3Bucket", e.target.value);
                        }}
                        required
                        disabled={busy}
                      />
                    </div>
                  </div>
                  <div className="col-2">
                    <div className="form-group">
                      <label className="form-label">Prefixo / Pasta (Opcional)</label>
                      <input
                        type="text"
                        className="form-input"
                        placeholder="starlight-backups"
                        value={form.s3Prefix}
                        onChange={function (e) {
                          updateField("s3Prefix", e.target.value);
                        }}
                        disabled={busy}
                      />
                    </div>
                  </div>
                </div>

                <div className="row clearfix">
                  <div className="col-2">
                    <div className="form-group">
                      <label className="form-label">Access Key ID</label>
                      <input
                        type="text"
                        className="form-input"
                        placeholder="AKIA..."
                        value={form.s3AccessKeyId}
                        onChange={function (e) {
                          updateField("s3AccessKeyId", e.target.value);
                        }}
                        required
                        disabled={busy}
                      />
                    </div>
                  </div>
                  <div className="col-2">
                    <div className="form-group">
                      <label className="form-label">
                        Secret Access Key{" "}
                        {editingProvider && editingProvider.hasS3Secret
                          ? "(deixe em branco para manter)"
                          : ""}
                      </label>
                      <input
                        type="password"
                        className="form-input"
                        placeholder={
                          editingProvider && editingProvider.hasS3Secret
                            ? "•••••••••••• (salva)"
                            : "Secret key..."
                        }
                        value={form.s3SecretAccessKey}
                        onChange={function (e) {
                          updateField("s3SecretAccessKey", e.target.value);
                        }}
                        required={!editingProvider || !editingProvider.hasS3Secret}
                        disabled={busy}
                      />
                    </div>
                  </div>
                </div>

                <div className="form-group">
                  <label className="dbm-check-label">
                    <input
                      type="checkbox"
                      checked={form.s3ForcePathStyle}
                      onChange={function (e) {
                        updateField("s3ForcePathStyle", e.target.checked);
                      }}
                      disabled={busy}
                    />{" "}
                    Usar Path-Style URL (recomendado para MinIO, R2 e provedores S3-compatíveis)
                  </label>
                </div>
              </div>
            ) : null}

            {form.type === "webdav" ? (
              <div>
                <div className="row clearfix">
                  <div className="col-2">
                    <div className="form-group">
                      <label className="form-label">URL WebDAV</label>
                      <input
                        type="text"
                        className="form-input"
                        placeholder="https://cloud.exemplo.com/remote.php/dav/files/user"
                        value={form.webdavUrl}
                        onChange={function (e) {
                          updateField("webdavUrl", e.target.value);
                        }}
                        required
                        disabled={busy}
                      />
                    </div>
                  </div>
                  <div className="col-2">
                    <div className="form-group">
                      <label className="form-label">Subpasta Base (Opcional)</label>
                      <input
                        type="text"
                        className="form-input"
                        placeholder="starlight-backups"
                        value={form.webdavBasePath}
                        onChange={function (e) {
                          updateField("webdavBasePath", e.target.value);
                        }}
                        disabled={busy}
                      />
                    </div>
                  </div>
                </div>
                <div className="row clearfix">
                  <div className="col-2">
                    <div className="form-group">
                      <label className="form-label">Usuário</label>
                      <input
                        type="text"
                        className="form-input"
                        value={form.webdavUsername}
                        onChange={function (e) {
                          updateField("webdavUsername", e.target.value);
                        }}
                        disabled={busy}
                      />
                    </div>
                  </div>
                  <div className="col-2">
                    <div className="form-group">
                      <label className="form-label">
                        Senha{" "}
                        {editingProvider && editingProvider.hasWebdavPassword
                          ? "(deixe em branco para manter)"
                          : ""}
                      </label>
                      <input
                        type="password"
                        className="form-input"
                        placeholder={
                          editingProvider && editingProvider.hasWebdavPassword
                            ? "•••••••• (salva)"
                            : "Senha ou App Password"
                        }
                        value={form.webdavPassword}
                        onChange={function (e) {
                          updateField("webdavPassword", e.target.value);
                        }}
                        disabled={busy}
                      />
                    </div>
                  </div>
                </div>
              </div>
            ) : null}

            {form.type === "sftp" ? (
              <div>
                <div className="row clearfix">
                  <div className="col-2">
                    <div className="form-group">
                      <label className="form-label">Host SFTP</label>
                      <input
                        type="text"
                        className="form-input"
                        placeholder="backup.exemplo.com"
                        value={form.sftpHost}
                        onChange={function (e) {
                          updateField("sftpHost", e.target.value);
                        }}
                        required
                        disabled={busy}
                      />
                    </div>
                  </div>
                  <div className="col-2">
                    <div className="form-group">
                      <label className="form-label">Porta SSH/SFTP</label>
                      <input
                        type="number"
                        className="form-input"
                        min={1}
                        max={65535}
                        value={form.sftpPort}
                        onChange={function (e) {
                          updateField("sftpPort", e.target.value);
                        }}
                        disabled={busy}
                      />
                    </div>
                  </div>
                </div>
                <div className="row clearfix">
                  <div className="col-2">
                    <div className="form-group">
                      <label className="form-label">Usuário</label>
                      <input
                        type="text"
                        className="form-input"
                        value={form.sftpUsername}
                        onChange={function (e) {
                          updateField("sftpUsername", e.target.value);
                        }}
                        required
                        disabled={busy}
                      />
                    </div>
                  </div>
                  <div className="col-2">
                    <div className="form-group">
                      <label className="form-label">
                        Senha (opcional se usar chave SSH){" "}
                        {editingProvider && editingProvider.hasSftpPassword
                          ? "(salva)"
                          : ""}
                      </label>
                      <input
                        type="password"
                        className="form-input"
                        value={form.sftpPassword}
                        onChange={function (e) {
                          updateField("sftpPassword", e.target.value);
                        }}
                        disabled={busy}
                      />
                    </div>
                  </div>
                </div>
                <div className="form-group">
                  <label className="form-label">Diretório Remoto</label>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="/backups"
                    value={form.sftpRemoteDir}
                    onChange={function (e) {
                      updateField("sftpRemoteDir", e.target.value);
                    }}
                    disabled={busy}
                  />
                </div>
                <div className="form-group">
                  <label className="form-label">
                    Chave Pública SSH ou Fingerprint SHA256 do Servidor (obrigatório)
                  </label>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA... ou SHA256:..."
                    value={form.sftpHostKey}
                    onChange={function (e) {
                      updateField("sftpHostKey", e.target.value);
                    }}
                    required
                    disabled={busy}
                  />
                  <div className="ws-field-hint">
                    Valida a identidade do servidor com StrictHostKeyChecking=yes para impedir interceptação (MITM). Obtenha com:{" "}
                    <code>ssh-keyscan -p {form.sftpPort || "22"} {form.sftpHost || "host"}</code>
                  </div>
                </div>
              </div>
            ) : null}

            <div className="form-group">
              <label className="dbm-check-label">
                <input
                  type="checkbox"
                  checked={form.isDefault}
                  onChange={function (e) {
                    updateField("isDefault", e.target.checked);
                  }}
                  disabled={busy}
                />{" "}
                Definir como provedor padrão global
              </label>
            </div>

            <div className="ws-actions-inline">
              <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
                {busy ? "Salvando..." : form.id ? "Salvar Alterações" : "Criar Provedor"}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy}
                onClick={function () {
                  setShowForm(false);
                  setForm(emptyForm());
                }}
              >
                Cancelar
              </button>
            </div>
          </form>
        ) : null}

        <div className="table-scroll">
          <table className="stats-table">
            <thead>
              <tr>
                <th>Nome</th>
                <th>Tipo</th>
                <th>Destino</th>
                <th className="ws-col-actions">Ações</th>
              </tr>
            </thead>
            <tbody>
              {providers.map(function (p) {
                var isTesting = testingId === p.id;
                var isConfirming = confirmDeleteId === p.id;
                return (
                  <tr key={p.id}>
                    <td>
                      <strong>{p.name}</strong>
                      {p.isDefault ? (
                        <span className="dbm-auto-pill">PADRÃO</span>
                      ) : null}
                    </td>
                    <td>
                      <span className="bkp-type-badge">{providerTypeLabel(p.type)}</span>
                    </td>
                    <td>
                      <code className="ws-code">{providerDestinationSummary(p)}</code>
                    </td>
                    <td className="ws-col-actions">
                      {isConfirming ? (
                        <div className="ws-actions-inline">
                          <button
                            type="button"
                            className="btn btn-danger btn-xs"
                            disabled={busy}
                            onClick={function () {
                              handleDelete(p.id);
                            }}
                          >
                            Confirmar
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            onClick={function () {
                              setConfirmDeleteId(null);
                            }}
                          >
                            Cancelar
                          </button>
                        </div>
                      ) : (
                        <div className="ws-actions-inline">
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            disabled={busy || isTesting}
                            onClick={function () {
                              handleTest(p.id);
                            }}
                          >
                            {isTesting ? "Testando..." : "Testar"}
                          </button>
                          {!p.isDefault ? (
                            <button
                              type="button"
                              className="btn btn-secondary btn-xs"
                              disabled={busy}
                              onClick={function () {
                                handleSetDefault(p.id);
                              }}
                            >
                              Tornar Padrão
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            disabled={busy}
                            onClick={function () {
                              startEdit(p);
                            }}
                          >
                            Editar
                          </button>
                          {providers.length > 1 ? (
                            <button
                              type="button"
                              className="btn btn-danger-outline btn-xs"
                              disabled={busy}
                              onClick={function () {
                                setConfirmDeleteId(p.id);
                              }}
                            >
                              Excluir
                            </button>
                          ) : null}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

export default (
  <Page
    url="/settings/backups"
    route={async () => {
      var providers: BackupProviderPublic[] = [];
      var error: string | null = null;
      try {
        var res = await api.get<ApiEnvelope<{ providers: BackupProviderPublic[] }>>(
          "/settings/backups"
        );
        if (res && res.data && Array.isArray(res.data.providers)) {
          providers = res.data.providers;
        }
      } catch (err: any) {
        if (!isAbortError(err)) {
          error = err && err.message ? err.message : "Erro ao carregar provedores de backup.";
        }
      }

      return function BackupProvidersPage() {
        return (
          <BackupProvidersView
            initialProviders={providers}
            initialError={error}
          />
        );
      };
    }}
  />
);
