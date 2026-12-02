import React, { useRef, useState } from "react";
import { api, isAbortError } from "../../../lib/api";
import { navigate, Page } from "../../../lib/page";
import {
  formatBackupBytes,
  formatBackupDate,
  providerTypeLabel,
  type BackupProviderPublic,
  type BackupRecordItem,
} from "../../settings/types";
import type { ApiEnvelope } from "../types";
import {
  fetchServiceForModule,
  ServiceModuleHeader,
  type AppServiceDetails,
} from "./types";

interface BackupsPayload {
  backups: BackupRecordItem[];
  providers: BackupProviderPublic[];
}

interface AppBackupsViewProps {
  workspaceId: string;
  serviceId: string;
  initialService: AppServiceDetails | null;
  initialBackups: BackupRecordItem[];
  initialProviders: BackupProviderPublic[];
  initialError: string | null;
}

function AppBackupsView(props: AppBackupsViewProps) {
  const [backups, setBackups] = useState<BackupRecordItem[]>(props.initialBackups);
  const [providers, setProviders] = useState<BackupProviderPublic[]>(props.initialProviders);
  const [selectedProviderId, setSelectedProviderId] = useState<string>(function () {
    var def = props.initialProviders.find(function (p) {
      return p.isDefault;
    });
    return def ? def.id : props.initialProviders[0] ? props.initialProviders[0].id : "";
  });
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(props.initialError);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  if (!props.initialService) {
    return (
      <div className="alert-error" role="alert">
        {error || "Serviço não encontrado."}
      </div>
    );
  }

  var apiBase =
    "/workspaces/" + props.workspaceId + "/services/" + props.serviceId;

  function refreshList() {
    setBusy(true);
    setError(null);
    api
      .get<ApiEnvelope<BackupsPayload>>(apiBase + "/backups")
      .then(function (res) {
        if (res && res.data) {
          setBackups(Array.isArray(res.data.backups) ? res.data.backups : []);
          if (Array.isArray(res.data.providers)) {
            setProviders(res.data.providers);
          }
        }
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao listar backups.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  function handleCreateBackup(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setInfoMsg(null);

    api
      .post<ApiEnvelope<BackupRecordItem>>(apiBase + "/backups", {
        action: "create",
        providerId: selectedProviderId || undefined,
        note: note.trim() || undefined,
      })
      .then(function (res) {
        if (res && res.data) {
          var created = res.data;
          setBackups(function (prev) {
            return [created].concat(prev);
          });
          setNote("");
          setInfoMsg(
            'Backup "' +
              created.fileName +
              '" criado (' +
              formatBackupBytes(created.sizeBytes) +
              ') em "' +
              created.providerName +
              '".'
          );
        }
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao gerar backup dos arquivos.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  function handleRestore(backupId: string) {
    setBusy(true);
    setError(null);
    setInfoMsg(null);

    api
      .post<ApiEnvelope<{ restored: boolean; fileName: string }>>(apiBase + "/backups", {
        action: "restore",
        backupId: backupId,
      })
      .then(function (res) {
        setConfirmRestoreId(null);
        setInfoMsg(
          'Arquivos restaurados com sucesso a partir de "' +
            (res && res.data ? res.data.fileName : "backup") +
            '".'
        );
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao restaurar backup.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  function handleDelete(backupId: string) {
    setBusy(true);
    setError(null);
    setInfoMsg(null);

    api
      .delete<ApiEnvelope<{ id: string; deleted: boolean }>>(apiBase + "/backups", {
        backupId: backupId,
      })
      .then(function () {
        setConfirmDeleteId(null);
        setBackups(function (prev) {
          return prev.filter(function (b) {
            return b.id !== backupId;
          });
        });
        setInfoMsg("Backup excluído com sucesso.");
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao excluir backup.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  function handleImportFile(e: React.ChangeEvent<HTMLInputElement>) {
    var file = e.target.files && e.target.files[0];
    if (!file) return;
    var uploadedName = file.name;

    setUploading(true);
    setError(null);
    setInfoMsg(null);

    fetch(
      "/api/workspaces/" +
        encodeURIComponent(props.workspaceId) +
        "/services/" +
        encodeURIComponent(props.serviceId) +
        "/backups/import",
      {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Filename": encodeURIComponent(uploadedName),
        },
        body: file,
      }
    )
      .then(function (resp) {
        return resp.json().then(function (json) {
          if (!resp.ok || !json.ok) {
            throw new Error(json && json.error ? json.error : "Erro ao importar backup.");
          }
          return json;
        });
      })
      .then(function (json) {
        setInfoMsg(
          'Arquivo "' +
            (json.data && json.data.fileName ? json.data.fileName : uploadedName) +
            '" importado e extraído para o diretório do serviço.'
        );
      })
      .catch(function (err) {
        setError(err && err.message ? err.message : "Erro ao importar arquivo de backup.");
      })
      .then(function () {
        setUploading(false);
        if (fileInputRef.current) fileInputRef.current.value = "";
      });
  }

  return (
    <div>
      <ServiceModuleHeader
        workspaceId={props.workspaceId}
        serviceId={props.serviceId}
        serviceName={props.initialService.name}
        moduleTitle="Backups"
        moduleSubtitle="Exporte os arquivos do serviço (.tar.gz) para um provedor global de backup ou restaure arquivos."
        activeSlug="backups"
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

      <div className="row clearfix">
        <div className="col-2">
          <div className="panel-card">
            <div className="module-header">
              <h2 className="module-title no-float">Exportar Arquivos (.tar.gz)</h2>
                <p className="module-desc">
                  Empacota e envia ao provedor escolhido.
                </p>
            </div>

            <form onSubmit={handleCreateBackup}>
              <div className="form-group">
                <label className="form-label clearfix">
                  <span>Provedor de Backup</span>{" "}
                  <a
                    href="/settings/backups"
                    className="bkp-inline-link"
                    onClick={function (e) {
                      e.preventDefault();
                      navigate("/settings/backups");
                    }}
                  >
                    Configurar provedores →
                  </a>
                </label>
                <select
                  className="form-input"
                  value={selectedProviderId}
                  onChange={function (e) {
                    setSelectedProviderId(e.target.value);
                  }}
                  disabled={busy}
                >
                  {providers.map(function (p) {
                    return (
                      <option key={p.id} value={p.id}>
                        {p.name} ({providerTypeLabel(p.type)}
                        {p.isDefault ? " · Padrão" : ""})
                      </option>
                    );
                  })}
                </select>
              </div>

              <div className="form-group">
                <label className="form-label">Descrição / Nota (Opcional)</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder="Ex.: Antes do deploy v2.1"
                  value={note}
                  onChange={function (e) {
                    setNote(e.target.value);
                  }}
                  disabled={busy}
                />
              </div>

              <button type="submit" className="btn btn-primary" disabled={busy || uploading}>
                {busy ? "Gerando Backup..." : "Exportar & Salvar Backup"}
              </button>
            </form>
          </div>
        </div>

        <div className="col-2">
          <div className="panel-card">
            <div className="module-header">
              <h2 className="module-title no-float">Importar Backup Local (.tar.gz)</h2>
                <p className="module-desc">
                  Envie um arquivo <code>.tar.gz</code> para extrair diretamente sobre o diretório do serviço.
                </p>
            </div>

            <div className="bkp-upload-box">
              <p className="module-desc">
                Os arquivos contidos no pacote serão extraídos em (sobrescrevendo arquivos com o mesmo nome).
              </p>
              <input
                ref={fileInputRef}
                type="file"
                accept=".tar.gz,.tgz,application/gzip"
                className="form-input bkp-file-input"
                onChange={handleImportFile}
                disabled={busy || uploading}
              />
              {uploading ? (
                <p className="form-hint">Enviando e extraindo backup, aguarde...</p>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      <div className="panel-card">
        <div className="module-header clearfix">
          <div className="dbm-head-left">
            <h2 className="module-title">Backups Salvos ({backups.length})</h2>
          </div>
          <div className="dbm-toolbar-right">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busy}
              onClick={refreshList}
            >
              Atualizar
            </button>
          </div>
        </div>

        {backups.length === 0 ? (
          <div className="ws-service-empty">
            Nenhum backup salvo ainda para este serviço.
          </div>
        ) : (
          <div className="table-scroll">
            <table className="stats-table">
              <thead>
                <tr>
                  <th>Arquivo</th>
                  <th>Provedor</th>
                  <th>Tamanho</th>
                  <th>Nota</th>
                  <th>Data</th>
                  <th className="ws-col-actions">Ações</th>
                </tr>
              </thead>
              <tbody>
                {backups.map(function (b) {
                  var isRestoring = confirmRestoreId === b.id;
                  var isDeleting = confirmDeleteId === b.id;
                  return (
                    <tr key={b.id}>
                      <td>
                        <code className="ws-code">{b.fileName}</code>
                      </td>
                      <td>
                        <span className="bkp-type-badge">
                          {providerTypeLabel(b.providerType)}
                        </span>{" "}
                        {b.providerName}
                      </td>
                      <td>{formatBackupBytes(b.sizeBytes)}</td>
                      <td>{b.note || "—"}</td>
                      <td>{formatBackupDate(b.createdAt)}</td>
                      <td className="ws-col-actions">
                        {isRestoring ? (
                          <div className="ws-actions-inline">
                            <button
                              type="button"
                              className="btn btn-primary btn-xs"
                              disabled={busy}
                              onClick={function () {
                                handleRestore(b.id);
                              }}
                            >
                              Confirmar Restauração
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-xs"
                              onClick={function () {
                                setConfirmRestoreId(null);
                              }}
                            >
                              Cancelar
                            </button>
                          </div>
                        ) : isDeleting ? (
                          <div className="ws-actions-inline">
                            <button
                              type="button"
                              className="btn btn-danger btn-xs"
                              disabled={busy}
                              onClick={function () {
                                handleDelete(b.id);
                              }}
                            >
                              Confirmar Exclusão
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
                            <a
                              href={"/api/backups/" + encodeURIComponent(b.id) + "/download"}
                              className="btn btn-secondary btn-xs"
                              download={b.fileName}
                            >
                              Baixar
                            </a>
                            <button
                              type="button"
                              className="btn btn-primary btn-xs"
                              disabled={busy}
                              onClick={function () {
                                setConfirmDeleteId(null);
                                setConfirmRestoreId(b.id);
                              }}
                            >
                              Restaurar
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger-outline btn-xs"
                              disabled={busy}
                              onClick={function () {
                                setConfirmRestoreId(null);
                                setConfirmDeleteId(b.id);
                              }}
                            >
                              Excluir
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

export default (
  <Page
    url="/workspaces/:id/services/:serviceId/backups"
    route={async (params) => {
      var loaded = await fetchServiceForModule(params.id, params.serviceId);
      var backups: BackupRecordItem[] = [];
      var providers: BackupProviderPublic[] = [];

      if (loaded.service) {
        try {
          var res = await api.get<ApiEnvelope<BackupsPayload>>(
            "/workspaces/" + params.id + "/services/" + params.serviceId + "/backups"
          );
          if (res && res.data) {
            backups = Array.isArray(res.data.backups) ? res.data.backups : [];
            providers = Array.isArray(res.data.providers) ? res.data.providers : [];
          }
        } catch {
          // ignore
        }
      }

      return function ServiceBackupsPage() {
        return (
          <AppBackupsView
            workspaceId={params.id}
            serviceId={params.serviceId}
            initialService={loaded.service}
            initialBackups={backups}
            initialProviders={providers}
            initialError={loaded.error}
          />
        );
      };
    }}
  />
);
