import React, { useEffect, useRef, useState } from "react";
import { api, isAbortError } from "../../../lib/api";
import { navigate } from "../../../lib/page";
import {
  formatBackupBytes,
  formatBackupDate,
  providerTypeLabel,
  type BackupProviderPublic,
  type BackupRecordItem,
} from "../../settings/types";
import type { ApiEnvelope } from "../types";

interface DatabaseBackupsTabProps {
  workspaceId: string;
  apiBase: string;
  engine: string;
  database: string;
  onError: (msg: string | null) => void;
  onInfo: (msg: string | null) => void;
  onDatabaseRestored: () => void;
}

function getEngineDumpLabel(engine: string): { tool: string; format: string; accept: string } {
  if (engine === "postgres") {
    return { tool: "pg_dump", format: ".sql.gz", accept: ".sql,.sql.gz,.gz" };
  }
  if (engine === "mysql") {
    return { tool: "mysqldump", format: ".sql.gz", accept: ".sql,.sql.gz,.gz" };
  }
  if (engine === "mariadb") {
    return { tool: "mariadb-dump", format: ".sql.gz", accept: ".sql,.sql.gz,.gz" };
  }
  if (engine === "mongodb") {
    return { tool: "mongodump", format: ".archive.gz", accept: ".archive,.archive.gz,.gz" };
  }
  return { tool: "Redis SAVE (RDB)", format: ".rdb.gz", accept: ".rdb,.rdb.gz,.gz" };
}

export function DatabaseBackupsTab(props: DatabaseBackupsTabProps) {
  const [backups, setBackups] = useState<BackupRecordItem[]>([]);
  const [providers, setProviders] = useState<BackupProviderPublic[]>([]);
  const [selectedProviderId, setSelectedProviderId] = useState("");
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  var dumpInfo = getEngineDumpLabel(props.engine);

  function loadBackups() {
    setLoading(true);
    api
      .get<ApiEnvelope<{ backups: BackupRecordItem[]; providers: BackupProviderPublic[] }>>(
        props.apiBase + "/backups",
        { params: { db: props.database } }
      )
      .then(function (res) {
        if (res && res.data) {
          setBackups(Array.isArray(res.data.backups) ? res.data.backups : []);
          var provs = Array.isArray(res.data.providers) ? res.data.providers : [];
          setProviders(provs);
          setSelectedProviderId(function (prev) {
            if (
              prev &&
              provs.some(function (p) {
                return p.id === prev;
              })
            ) {
              return prev;
            }
            var def = provs.find(function (p) {
              return p.isDefault;
            });
            return def ? def.id : provs[0] ? provs[0].id : "";
          });
        }
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        props.onError(err && err.message ? err.message : "Erro ao carregar backups do banco.");
      })
      .then(function () {
        setLoading(false);
      });
  }

  useEffect(
    function () {
      loadBackups();
    },
    [props.apiBase, props.database]
  );

  function handleCreateDump(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    props.onError(null);
    props.onInfo(null);

    api
      .post<ApiEnvelope<BackupRecordItem>>(props.apiBase + "/backups", {
        action: "create",
        db: props.database,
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
          props.onInfo(
            'Dump "' +
              created.fileName +
              '" salvo (' +
              formatBackupBytes(created.sizeBytes) +
              ') em "' +
              created.providerName +
              '".'
          );
        }
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        props.onError(err && err.message ? err.message : "Erro ao gerar dump do banco.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  function handleRestore(backupId: string) {
    setBusy(true);
    props.onError(null);
    props.onInfo(null);

    api
      .post<ApiEnvelope<{ imported: boolean; fileName: string; database: string }>>(
        props.apiBase + "/backups",
        {
          action: "restore",
          db: props.database,
          backupId: backupId,
        }
      )
      .then(function (res) {
        setConfirmRestoreId(null);
        props.onInfo(
          'Backup "' +
            (res && res.data ? res.data.fileName : "dump") +
            '" importado com sucesso em "' +
            props.database +
            '".'
        );
        props.onDatabaseRestored();
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        props.onError(err && err.message ? err.message : "Erro ao restaurar dump no banco.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  function handleDelete(backupId: string) {
    setBusy(true);
    props.onError(null);
    props.onInfo(null);

    api
      .delete<ApiEnvelope<{ id: string; deleted: boolean }>>(props.apiBase + "/backups", {
        backupId: backupId,
      })
      .then(function () {
        setConfirmDeleteId(null);
        setBackups(function (prev) {
          return prev.filter(function (b) {
            return b.id !== backupId;
          });
        });
        props.onInfo("Backup removido com sucesso.");
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        props.onError(err && err.message ? err.message : "Erro ao excluir backup.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  function handleImportUpload(e: React.ChangeEvent<HTMLInputElement>) {
    var file = e.target.files && e.target.files[0];
    if (!file) return;
    var uploadedName = file.name;

    setUploading(true);
    props.onError(null);
    props.onInfo(null);

    fetch(
      "/api/workspaces/" +
        encodeURIComponent(props.workspaceId) +
        "/databases/" +
        encodeURIComponent(props.engine) +
        "/backups/import?db=" +
        encodeURIComponent(props.database),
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
        props.onInfo(
          'Arquivo "' +
            (json.data && json.data.fileName ? json.data.fileName : uploadedName) +
            '" importado com sucesso no banco "' +
            props.database +
            '".'
        );
        props.onDatabaseRestored();
      })
      .catch(function (err) {
        props.onError(err && err.message ? err.message : "Erro ao importar arquivo de dump.");
      })
      .then(function () {
        setUploading(false);
        if (fileInputRef.current) fileInputRef.current.value = "";
      });
  }

  return (
    <div>
      <div className="module-header clearfix">
        <div className="dbm-head-left">
          <h2 className="module-title">
            Backups &amp; Dumps de <code>{props.database}</code>
          </h2>
          <p className="module-desc">
            Gere dumps ({dumpInfo.tool} → <code>{dumpInfo.format}</code>) em provedores globais ou importe arquivos de backup.
          </p>
        </div>
        <div className="dbm-toolbar-right">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading || busy}
            onClick={loadBackups}
          >
            {loading ? "Atualizando..." : "Atualizar"}
          </button>
        </div>
      </div>

      <div className="row clearfix">
        <div className="col-2">
          <div className="dbm-inline-editor">
            <h3 className="dbm-editor-title">Gerar Dump ({dumpInfo.tool})</h3>
            <form onSubmit={handleCreateDump}>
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
                    Gerenciar provedores →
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
                <label className="form-label">Nota / Descrição (Opcional)</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder="Ex.: Snapshot antes de migration"
                  value={note}
                  onChange={function (e) {
                    setNote(e.target.value);
                  }}
                  disabled={busy}
                />
              </div>

              <button type="submit" className="btn btn-primary btn-sm" disabled={busy || uploading}>
                {busy ? "Gerando Dump..." : "Fazer Dump & Salvar"}
              </button>
            </form>
          </div>
        </div>

        <div className="col-2">
          <div className="dbm-inline-editor">
            <h3 className="dbm-editor-title">Importar Backup de Arquivo</h3>
            <p className="module-desc">
              Selecione um dump ({dumpInfo.accept}) para importar diretamente no banco{" "}
              <code>{props.database}</code>. Arquivos <code>.gz</code> são descompactados automaticamente.
            </p>
            <input
              ref={fileInputRef}
              type="file"
              accept={dumpInfo.accept}
              className="form-input bkp-file-input"
              onChange={handleImportUpload}
              disabled={busy || uploading}
            />
            {uploading ? (
              <p className="form-hint">Enviando e executando importação no banco, aguarde...</p>
            ) : null}
          </div>
        </div>
      </div>

      {loading && backups.length === 0 ? (
        <div className="ws-service-empty">Carregando backups...</div>
      ) : backups.length === 0 ? (
        <div className="ws-service-empty">
          Nenhum backup salvo ainda para o banco <code>{props.database}</code>.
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
                            Confirmar Importação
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
                            Importar / Restaurar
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
  );
}
