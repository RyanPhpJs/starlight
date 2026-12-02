import React, { useEffect, useState } from "react";
import { api, isAbortError } from "../../../lib/api";
import type { ApiEnvelope } from "../types";
import type { PostgresExtensionInfo } from "./types";

interface PostgresExtensionsTabProps {
  apiBase: string;
  database: string;
  onError: (msg: string | null) => void;
  onInfo: (msg: string | null) => void;
}

type ExtFilterMode = "popular" | "installed" | "all";

export function PostgresExtensionsTab(props: PostgresExtensionsTabProps) {
  const [extensions, setExtensions] = useState<PostgresExtensionInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [filterMode, setFilterMode] = useState<ExtFilterMode>("popular");
  const [search, setSearch] = useState("");
  const [busyExt, setBusyExt] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  function loadExtensions() {
    if (!props.apiBase || !props.database) return;
    setLoading(true);
    api
      .get<ApiEnvelope<PostgresExtensionInfo[]>>(props.apiBase + "/extensions", {
        params: { db: props.database },
      })
      .then(function (res) {
        setExtensions(res && Array.isArray(res.data) ? res.data : []);
        setLoading(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        props.onError(err && err.message ? err.message : "Erro ao carregar extensões.");
        setLoading(false);
      });
  }

  useEffect(
    function () {
      loadExtensions();
    },
    [props.apiBase, props.database]
  );

  function handleInstall(ext: PostgresExtensionInfo) {
    setBusyExt(ext.name);
    props.onError(null);
    props.onInfo(
      ext.externalPackage || ext.requiresPreload
        ? 'Instalando "' +
            ext.name +
            '" (pode levar alguns segundos se precisar compilar ou reiniciar o PostgreSQL)...'
        : null
    );

    api
      .post<
        ApiEnvelope<{
          name: string;
          installed: true;
          restarted: boolean;
          extensions: PostgresExtensionInfo[];
        }>
      >(props.apiBase + "/extensions", {
        db: props.database,
        name: ext.name,
        cascade: true,
      })
      .then(function (res) {
        if (res && res.data && Array.isArray(res.data.extensions)) {
          setExtensions(res.data.extensions);
        } else {
          loadExtensions();
        }
        var restartedNote =
          res && res.data && res.data.restarted
            ? " (PostgreSQL reiniciado para carregar shared_preload_libraries)"
            : "";
        props.onInfo(
          'Extensão "' +
            ext.name +
            '" instalada com sucesso em "' +
            props.database +
            '"' +
            restartedNote +
            "."
        );
        setBusyExt(null);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        props.onInfo(null);
        props.onError(
          err && err.message ? err.message : 'Erro ao instalar extensão "' + ext.name + '".'
        );
        setBusyExt(null);
      });
  }

  function handleUninstall(extName: string, cascade: boolean) {
    setBusyExt(extName);
    props.onError(null);
    props.onInfo(null);

    api
      .delete<ApiEnvelope<{ extensions: PostgresExtensionInfo[] }>>(
        props.apiBase + "/extensions",
        {
          db: props.database,
          name: extName,
          cascade: cascade,
        }
      )
      .then(function (res) {
        if (res && res.data && Array.isArray(res.data.extensions)) {
          setExtensions(res.data.extensions);
        } else {
          loadExtensions();
        }
        setConfirmRemove(null);
        props.onInfo('Extensão "' + extName + '" removida de "' + props.database + '".');
        setBusyExt(null);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        props.onError(
          err && err.message ? err.message : 'Erro ao remover extensão "' + extName + '".'
        );
        setBusyExt(null);
      });
  }

  var q = search.trim().toLowerCase();
  var installedCount = extensions.filter(function (e) {
    return e.installed;
  }).length;
  var popularCount = extensions.filter(function (e) {
    return e.popular;
  }).length;

  var filtered = extensions.filter(function (ext) {
    if (filterMode === "installed" && !ext.installed) return false;
    if (filterMode === "popular" && !ext.popular && !ext.installed) return false;
    if (q) {
      return (
        ext.name.toLowerCase().indexOf(q) !== -1 ||
        ext.comment.toLowerCase().indexOf(q) !== -1
      );
    }
    return true;
  });

  return (
    <div>
      <div className="module-header clearfix">
        <div className="dbm-head-left">
          <h2 className="module-title">
            Extensões PostgreSQL em <code>{props.database}</code>
          </h2>
          <p className="module-desc">
            Instale extensões nativas (como <code>pg_trgm</code>, <code>uuid-ossp</code>,{" "}
            <code>pgcrypto</code>) e extensões externas (como <code>pg_cron</code> e{" "}
            <code>vector</code>).
          </p>
        </div>
        <div className="dbm-toolbar-right">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading || busyExt !== null}
            onClick={loadExtensions}
          >
            {loading ? "Atualizando..." : "Atualizar"}
          </button>
        </div>
      </div>

      {/* Filtro + Busca */}
      <div className="dbm-ext-toolbar clearfix">
        <div className="dbm-subtabs dbm-ext-pills clearfix">
          <button
            type="button"
            className={
              "dbm-subtab-btn" + (filterMode === "popular" ? " dbm-subtab-active" : "")
            }
            onClick={function () {
              setFilterMode("popular");
            }}
          >
            Populares ({popularCount})
          </button>
          <button
            type="button"
            className={
              "dbm-subtab-btn" + (filterMode === "installed" ? " dbm-subtab-active" : "")
            }
            onClick={function () {
              setFilterMode("installed");
            }}
          >
            Instaladas ({installedCount})
          </button>
          <button
            type="button"
            className={
              "dbm-subtab-btn" + (filterMode === "all" ? " dbm-subtab-active" : "")
            }
            onClick={function () {
              setFilterMode("all");
            }}
          >
            Todas ({extensions.length})
          </button>
        </div>

        <div className="dbm-ext-search">
          <input
            type="text"
            className="form-input dbm-tbl-input"
            placeholder="Buscar extensão (ex.: pg_trgm, pg_cron, uuid)..."
            value={search}
            onChange={function (e) {
              setSearch(e.target.value);
            }}
          />
        </div>
      </div>

      {loading && extensions.length === 0 ? (
        <div className="ws-service-empty">Carregando extensões disponíveis...</div>
      ) : filtered.length === 0 ? (
        <div className="ws-service-empty">
          Nenhuma extensão encontrada com os filtros atuais.
        </div>
      ) : (
        <div className="table-scroll">
          <table className="stats-table">
            <thead>
              <tr>
                <th>Extensão</th>
                <th>Descrição</th>
                <th>Versão</th>
                <th>Status</th>
                <th className="ws-col-actions">Ação</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(function (ext) {
                var isBusy = busyExt === ext.name;
                var confirming = confirmRemove === ext.name;

                return (
                  <tr key={ext.name}>
                    <td>
                      <code className="ws-code">{ext.name}</code>
                      {ext.externalPackage ? (
                        <span className="dbm-uq-pill">EXTERNA</span>
                      ) : null}
                      {ext.requiresPreload ? (
                        <span className="dbm-pk-pill">PRELOAD</span>
                      ) : null}
                    </td>
                    <td>{ext.comment || "-"}</td>
                    <td>
                      <code className="ws-code">
                        {ext.installedVersion || ext.defaultVersion || "-"}
                      </code>
                    </td>
                    <td>
                      {ext.installed ? (
                        <span className="live-badge live-badge-online">Instalada</span>
                      ) : (
                        <span className="live-badge live-badge-warn">Não instalada</span>
                      )}
                    </td>
                    <td className="ws-col-actions">
                      {ext.installed ? (
                        confirming ? (
                          <div className="ws-actions-inline">
                            <button
                              type="button"
                              className="btn btn-danger btn-xs"
                              disabled={busyExt !== null}
                              onClick={function () {
                                handleUninstall(ext.name, false);
                              }}
                            >
                              {isBusy ? "Removendo..." : "Confirmar"}
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger-outline btn-xs"
                              disabled={busyExt !== null}
                              onClick={function () {
                                handleUninstall(ext.name, true);
                              }}
                            >
                              Cascade
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-xs"
                              onClick={function () {
                                setConfirmRemove(null);
                              }}
                            >
                              Cancelar
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-danger-outline btn-xs"
                            disabled={busyExt !== null}
                            onClick={function () {
                              setConfirmRemove(ext.name);
                            }}
                          >
                            Remover
                          </button>
                        )
                      ) : (
                        <button
                          type="button"
                          className="btn btn-primary btn-xs"
                          disabled={busyExt !== null}
                          onClick={function () {
                            handleInstall(ext);
                          }}
                        >
                          {isBusy ? "Instalando..." : "Instalar"}
                        </button>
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
