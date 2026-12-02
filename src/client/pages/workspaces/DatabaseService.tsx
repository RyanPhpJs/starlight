import React, { useEffect, useState } from "react";
import { api, isAbortError } from "../../lib/api";
import { navigate, Page } from "../../lib/page";
import type { ApiEnvelope } from "./types";
import { DatabaseBackupsTab } from "./database/DatabaseBackupsTab";
import { DatabaseTypesTab } from "./database/DatabaseTypesTab";
import { PostgresExtensionsTab } from "./database/PostgresExtensionsTab";
import { QueryConsoleTab } from "./database/QueryConsoleTab";
import { TableDataTab } from "./database/TableDataTab";
import { TableStructureTab } from "./database/TableStructureTab";
import {
  buildConnectionUri,
  getSqlTypeOptionGroups,
  type DatabaseCustomType,
  type DatabaseServiceStatus,
} from "./database/types";

type DbView =
  | "databases"
  | "tables"
  | "types"
  | "extensions"
  | "backups"
  | "rows"
  | "structure"
  | "console"
  | "connection";

interface NewTableColDraft {
  name: string;
  type: string;
  nullable: boolean;
  primaryKey: boolean;
  autoIncrement: boolean;
  unique: boolean;
  defaultValue: string;
}

interface DatabaseServiceViewProps {
  initialStatus: DatabaseServiceStatus | null;
  initialDatabases: string[];
  initialError: string | null;
  workspaceId: string;
}

function DatabaseServiceView(props: DatabaseServiceViewProps) {
  const [status, setStatus] = useState<DatabaseServiceStatus | null>(props.initialStatus);
  const [error, setError] = useState<string | null>(props.initialError);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [toggling, setToggling] = useState(false);
  const [showPass, setShowPass] = useState(false);

  // Página atual (sempre full-width, alternável via Breadcrumb)
  const [view, setView] = useState<DbView>("databases");

  // Bancos de dados
  const [databases, setDatabases] = useState<string[]>(props.initialDatabases);
  const [loadingDbs, setLoadingDbs] = useState(false);
  const [selectedDb, setSelectedDb] = useState<string>("");
  const [newDbName, setNewDbName] = useState("");
  const [renamingDb, setRenamingDb] = useState<string | null>(null);
  const [renameDbValue, setRenameDbValue] = useState("");
  const [confirmDeleteDb, setConfirmDeleteDb] = useState<string | null>(null);
  const [busyDb, setBusyDb] = useState(false);

  // Tabelas / Collections / Chaves
  const [tables, setTables] = useState<string[]>([]);
  const [loadingTables, setLoadingTables] = useState(false);
  const [selectedTable, setSelectedTable] = useState<string>("");
  const [showCreateTable, setShowCreateTable] = useState(false);
  const [newTableName, setNewTableName] = useState("");
  const [newTableCols, setNewTableCols] = useState<NewTableColDraft[]>(function () {
    var isPgInit = props.initialStatus && props.initialStatus.engine === "postgres";
    return [
      {
        name: "id",
        type: isPgInit ? "SERIAL" : "INT",
        nullable: false,
        primaryKey: true,
        autoIncrement: true,
        unique: false,
        defaultValue: "",
      },
      {
        name: "nome",
        type: "VARCHAR(120)",
        nullable: false,
        primaryKey: false,
        autoIncrement: false,
        unique: false,
        defaultValue: "",
      },
    ];
  });
  const [renamingTable, setRenamingTable] = useState<string | null>(null);
  const [renameTableValue, setRenameTableValue] = useState("");
  const [confirmDeleteTable, setConfirmDeleteTable] = useState<string | null>(null);
  const [busyTable, setBusyTable] = useState(false);

  // Tipos personalizados / Enums do banco selecionado
  const [customTypes, setCustomTypes] = useState<DatabaseCustomType[]>([]);
  const [loadingTypes, setLoadingTypes] = useState(false);

  var apiBase = status
    ? "/workspaces/" + status.workspaceId + "/databases/" + status.engine
    : "";

  function loadDatabases(baseOverride?: string) {
    var base = baseOverride || apiBase;
    if (!base) return;
    setLoadingDbs(true);
    api
      .get<ApiEnvelope<string[]>>(base + "/databases")
      .then(function (res) {
        var list = res && Array.isArray(res.data) ? res.data : [];
        setDatabases(list);
        setLoadingDbs(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao listar bancos.");
        setLoadingDbs(false);
      });
  }

  function loadTables(dbName: string) {
    if (!apiBase || !dbName) {
      setTables([]);
      return;
    }
    setLoadingTables(true);
    api
      .get<ApiEnvelope<string[]>>(apiBase + "/tables", { params: { db: dbName } })
      .then(function (res) {
        setTables(res && Array.isArray(res.data) ? res.data : []);
        setLoadingTables(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setTables([]);
        setError(err && err.message ? err.message : "Erro ao listar tabelas.");
        setLoadingTables(false);
      });
  }

  function loadCustomTypes(dbName: string) {
    if (!apiBase || !dbName || !status) {
      setCustomTypes([]);
      return;
    }
    if (status.engine === "mongodb" || status.engine === "redis") {
      setCustomTypes([]);
      return;
    }
    setLoadingTypes(true);
    api
      .get<ApiEnvelope<DatabaseCustomType[]>>(apiBase + "/types", {
        params: { db: dbName },
      })
      .then(function (res) {
        setCustomTypes(res && Array.isArray(res.data) ? res.data : []);
        setLoadingTypes(false);
      })
      .catch(function () {
        setCustomTypes([]);
        setLoadingTypes(false);
      });
  }

  useEffect(
    function () {
      if (status && status.running && selectedDb) {
        loadTables(selectedDb);
        loadCustomTypes(selectedDb);
      } else {
        setTables([]);
        setCustomTypes([]);
      }
    },
    [status ? status.running : false, selectedDb]
  );

  if (!status) {
    return (
      <div>
        <div className="section-header clearfix">
          <div className="section-header-left">
            <h1 className="section-title">Serviço de Banco de Dados</h1>
          </div>
          <div className="section-header-right">
            <a
              href={"/workspaces/" + props.workspaceId}
              className="btn btn-secondary"
              onClick={function (e) {
                e.preventDefault();
                navigate("/workspaces/" + props.workspaceId);
              }}
            >
              Voltar ao Workspace
            </a>
          </div>
        </div>
        <div className="alert-error" role="alert">
          {error || "Serviço não encontrado."}
        </div>
      </div>
    );
  }

  var currentStatus = status;
  var isMongo = currentStatus.engine === "mongodb";
  var isRedis = currentStatus.engine === "redis";
  var isPg = currentStatus.engine === "postgres";
  var isSql = !isMongo && !isRedis;

  function goToDatabases() {
    setError(null);
    setInfoMsg(null);
    setShowCreateTable(false);
    setSelectedDb("");
    setSelectedTable("");
    setView("databases");
    loadDatabases();
  }

  function openDatabaseView(
    dbName: string,
    target: "tables" | "types" | "extensions" | "backups" | "console"
  ) {
    setError(null);
    setInfoMsg(null);
    setShowCreateTable(false);
    setSelectedDb(dbName);
    setSelectedTable("");
    setView(target);
  }

  function openTableView(tblName: string, target: "rows" | "structure") {
    setError(null);
    setInfoMsg(null);
    setShowCreateTable(false);
    setSelectedTable(tblName);
    setView(target);
  }

  function handleToggle(nextEnabled: boolean) {
    setToggling(true);
    setError(null);
    setInfoMsg(null);

    api
      .post<ApiEnvelope<DatabaseServiceStatus>>(apiBase + "/toggle", {
        enabled: nextEnabled,
      })
      .then(function (res) {
        if (res && res.data) {
          var updated = res.data;
          setStatus(updated);
          if (updated.running) {
            setInfoMsg(
              updated.displayName +
                " ligado com alias '" +
                updated.networkAlias +
                "'."
            );
            setView("databases");
            loadDatabases(apiBase);
          } else {
            setInfoMsg(updated.displayName + " desligado.");
            setDatabases([]);
            setSelectedDb("");
            setTables([]);
            setSelectedTable("");
            setCustomTypes([]);
            setView("databases");
          }
        }
        setToggling(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(
          err && err.message ? err.message : "Falha ao alterar estado do serviço."
        );
        setToggling(false);
      });
  }

  // ---- CRUD Bancos ----
  function handleCreateDb(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    var trimmed = newDbName.trim();
    if (!trimmed) return;
    setBusyDb(true);
    setError(null);
    setInfoMsg(null);

    api
      .post<ApiEnvelope<{ name: string }>>(apiBase + "/databases", { name: trimmed })
      .then(function () {
        setNewDbName("");
        setInfoMsg('Banco "' + trimmed + '" criado com sucesso.');
        loadDatabases(apiBase);
        setBusyDb(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao criar banco.");
        setBusyDb(false);
      });
  }

  function handleRenameDb(oldName: string) {
    var next = renameDbValue.trim();
    if (!next || next === oldName) {
      setRenamingDb(null);
      return;
    }
    setBusyDb(true);
    setError(null);
    setInfoMsg(null);

    api
      .put<ApiEnvelope<{ oldName: string; newName: string }>>(apiBase + "/databases", {
        oldName: oldName,
        newName: next,
      })
      .then(function () {
        setRenamingDb(null);
        if (selectedDb === oldName) setSelectedDb(next);
        setInfoMsg('Banco "' + oldName + '" renomeado para "' + next + '".');
        loadDatabases(apiBase);
        setBusyDb(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao renomear banco.");
        setBusyDb(false);
      });
  }

  function handleDeleteDb(dbName: string) {
    setBusyDb(true);
    setError(null);
    setInfoMsg(null);

    api
      .delete<ApiEnvelope<{ name: string }>>(apiBase + "/databases", { name: dbName })
      .then(function () {
        setConfirmDeleteDb(null);
        setInfoMsg(
          isRedis
            ? 'Banco "' + dbName + '" limpo (FLUSHDB).'
            : 'Banco "' + dbName + '" excluído.'
        );
        if (selectedDb === dbName) {
          setSelectedDb("");
          setSelectedTable("");
        }
        loadDatabases(apiBase);
        setBusyDb(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao excluir banco.");
        setBusyDb(false);
      });
  }

  // ---- CRUD Tabelas ----
  function handleCreateTable(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    var cleanName = newTableName.trim();
    if (!cleanName || !selectedDb) return;

    setBusyTable(true);
    setError(null);
    setInfoMsg(null);

    var payload: Record<string, unknown> = {
      db: selectedDb,
      name: cleanName,
    };
    if (isSql) {
      var validCols = newTableCols
        .filter(function (c) {
          return c.name.trim() && c.type.trim();
        })
        .map(function (c) {
          return {
            name: c.name.trim(),
            type: c.type.trim(),
            nullable: c.nullable,
            primaryKey: c.primaryKey,
            autoIncrement: c.autoIncrement,
            unique: c.unique,
            defaultValue: c.defaultValue.trim() || undefined,
          };
        });
      if (validCols.length === 0) {
        setError("Defina ao menos uma coluna para a nova tabela.");
        setBusyTable(false);
        return;
      }
      payload.columns = validCols;
    }

    api
      .post<ApiEnvelope<{ table: string }>>(apiBase + "/tables", payload)
      .then(function () {
        setNewTableName("");
        setShowCreateTable(false);
        setInfoMsg(
          (isMongo ? "Collection" : isRedis ? "Chave" : "Tabela") +
            ' "' +
            cleanName +
            '" criada.'
        );
        loadTables(selectedDb);
        setBusyTable(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao criar tabela.");
        setBusyTable(false);
      });
  }

  function handleRenameTable(oldTable: string) {
    var next = renameTableValue.trim();
    if (!next || next === oldTable || !selectedDb) {
      setRenamingTable(null);
      return;
    }
    setBusyTable(true);
    setError(null);
    setInfoMsg(null);

    api
      .put<ApiEnvelope<{ oldName: string; newName: string }>>(apiBase + "/tables", {
        db: selectedDb,
        oldName: oldTable,
        newName: next,
      })
      .then(function () {
        setRenamingTable(null);
        if (selectedTable === oldTable) setSelectedTable(next);
        setInfoMsg('"' + oldTable + '" renomeada para "' + next + '".');
        loadTables(selectedDb);
        setBusyTable(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao renomear tabela.");
        setBusyTable(false);
      });
  }

  function handleDeleteTable(tblName: string, cascade: boolean) {
    if (!selectedDb) return;
    setBusyTable(true);
    setError(null);
    setInfoMsg(null);

    api
      .delete<ApiEnvelope<{ table: string }>>(apiBase + "/tables", {
        db: selectedDb,
        name: tblName,
        cascade: cascade,
      })
      .then(function () {
        setConfirmDeleteTable(null);
        setInfoMsg('"' + tblName + '" removida.');
        if (selectedTable === tblName) {
          setSelectedTable("");
        }
        loadTables(selectedDb);
        setBusyTable(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao excluir tabela.");
        setBusyTable(false);
      });
  }

  var sqlTypeGroups = getSqlTypeOptionGroups(currentStatus.engine, customTypes);
  var isTableLevel = (view === "rows" || view === "structure") && Boolean(selectedDb && selectedTable);
  var isDbLevel = Boolean(selectedDb) && view !== "databases";

  return (
    <div>
      {/* Header do serviço */}
      <div className="section-header clearfix">
        <div className="section-header-left">
          <div className="db-title-bar">
            <img
              src={currentStatus.logo}
              alt={currentStatus.displayName}
              className="db-header-logo"
            />
            <h1 className="section-title db-header-title">
              {currentStatus.displayName}
            </h1>

            <label
              className={
                "switch-control" + (toggling ? " switch-control-disabled" : "")
              }
              title={
                currentStatus.running
                  ? "Desligar " + currentStatus.displayName
                  : "Ligar " + currentStatus.displayName
              }
            >
              <input
                type="checkbox"
                checked={currentStatus.running}
                disabled={toggling}
                onChange={function (e) {
                  handleToggle(e.target.checked);
                }}
              />
              <span className="switch-slider" />
            </label>

            <span
              className={
                currentStatus.running
                  ? "live-badge live-badge-online db-switch-status"
                  : "live-badge live-badge-warn db-switch-status"
              }
            >
              {toggling
                ? currentStatus.running
                  ? "Desligando..."
                  : "Iniciando..."
                : currentStatus.running
                  ? "Ligado"
                  : "Desligado"}
            </span>
          </div>

          <p className="section-desc">
            Workspace: <strong>{currentStatus.workspaceName}</strong> · Host:{" "}
            <code>{currentStatus.networkAlias}</code>:{currentStatus.port} · Rede:{" "}
            <code>{currentStatus.networkName}</code>
          </p>
        </div>

        <div className="section-header-right">
          <a
            href={"/workspaces/" + currentStatus.workspaceId}
            className="btn btn-secondary"
            onClick={function (e) {
              e.preventDefault();
              navigate("/workspaces/" + currentStatus.workspaceId);
            }}
          >
            Voltar ao Workspace
          </a>
        </div>
      </div>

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

      {!currentStatus.running ? (
        <div className="panel-card ws-empty">
          <h2 className="ws-empty-title">
            {currentStatus.displayName} está desligado
          </h2>
          <p className="module-desc">
            Ative o switch acima para{" "}
            {currentStatus.exists
              ? "ligar o container existente"
              : "criar e iniciar o container com alias '" +
                currentStatus.networkAlias +
                "'"}
            .
          </p>
        </div>
      ) : (
        <div className="panel-card dbm-container">
          {/* ========================
              BREADCRUMB INTERATIVO + SELETOR DE PÁGINAS
             ======================== */}
          <div className="dbm-nav-bar clearfix">
            <div className="dbm-nav-crumbs">
              <button
                type="button"
                className={
                  view === "databases" ? "dbm-crumb-current" : "dbm-crumb-link"
                }
                onClick={goToDatabases}
              >
                Bancos
              </button>

              {isDbLevel ? (
                <span>
                  <span className="dbm-crumb-sep">›</span>
                  <button
                    type="button"
                    className={
                      view === "tables" ? "dbm-crumb-current" : "dbm-crumb-link"
                    }
                    onClick={function () {
                      setError(null);
                      setShowCreateTable(false);
                      setSelectedTable("");
                      setView("tables");
                    }}
                  >
                    {selectedDb}
                  </button>
                </span>
              ) : null}

              {isDbLevel && view === "tables" ? (
                <span>
                  <span className="dbm-crumb-sep">›</span>
                  <strong className="dbm-crumb-current">
                    {currentStatus.entityLabel}
                  </strong>
                </span>
              ) : null}

              {isDbLevel && view === "types" ? (
                <span>
                  <span className="dbm-crumb-sep">›</span>
                  <strong className="dbm-crumb-current">Tipos &amp; Enums</strong>
                </span>
              ) : null}

              {isDbLevel && view === "extensions" ? (
                <span>
                  <span className="dbm-crumb-sep">›</span>
                  <strong className="dbm-crumb-current">Extensões</strong>
                </span>
              ) : null}

              {isDbLevel && view === "backups" ? (
                <span>
                  <span className="dbm-crumb-sep">›</span>
                  <strong className="dbm-crumb-current">Backups</strong>
                </span>
              ) : null}

              {isTableLevel ? (
                <span>
                  <span className="dbm-crumb-sep">›</span>
                  <button
                    type="button"
                    className="dbm-crumb-link"
                    onClick={function () {
                      setError(null);
                      setSelectedTable("");
                      setView("tables");
                    }}
                  >
                    {currentStatus.entityLabel}
                  </button>
                  <span className="dbm-crumb-sep">›</span>
                  <button
                    type="button"
                    className={
                      view === "rows" ? "dbm-crumb-current" : "dbm-crumb-link"
                    }
                    onClick={function () {
                      setError(null);
                      setView("rows");
                    }}
                  >
                    {selectedTable}
                  </button>
                  <span className="dbm-crumb-sep">›</span>
                  <strong className="dbm-crumb-current">
                    {view === "structure" ? "Estrutura" : "Registros"}
                  </strong>
                </span>
              ) : null}

              {view === "console" ? (
                <span>
                  <span className="dbm-crumb-sep">›</span>
                  <strong className="dbm-crumb-current">Console &amp; Explain</strong>
                </span>
              ) : null}

              {view === "connection" ? (
                <span>
                  <span className="dbm-crumb-sep">›</span>
                  <strong className="dbm-crumb-current">Conexão</strong>
                </span>
              ) : null}
            </div>

            {/* Botões contextuais de navegação rápida entre as páginas */}
            <div className="dbm-nav-pills">
              {isTableLevel ? (
                <>
                  <button
                    type="button"
                    className={
                      "dbm-pill-btn" + (view === "rows" ? " dbm-pill-active" : "")
                    }
                    onClick={function () {
                      setError(null);
                      setView("rows");
                    }}
                  >
                    Registros
                  </button>
                  {!isRedis ? (
                    <button
                      type="button"
                      className={
                        "dbm-pill-btn" + (view === "structure" ? " dbm-pill-active" : "")
                      }
                      onClick={function () {
                        setError(null);
                        setView("structure");
                      }}
                    >
                      Estrutura
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="dbm-pill-btn"
                    onClick={function () {
                      setError(null);
                      setView("console");
                    }}
                  >
                    Console
                  </button>
                </>
              ) : isDbLevel ? (
                <>
                  <button
                    type="button"
                    className={
                      "dbm-pill-btn" + (view === "tables" ? " dbm-pill-active" : "")
                    }
                    onClick={function () {
                      setError(null);
                      setSelectedTable("");
                      setView("tables");
                    }}
                  >
                    {currentStatus.entityLabel} ({tables.length})
                  </button>
                  {isSql ? (
                    <button
                      type="button"
                      className={
                        "dbm-pill-btn" + (view === "types" ? " dbm-pill-active" : "")
                      }
                      onClick={function () {
                        setError(null);
                        setView("types");
                      }}
                    >
                      Tipos / Enums ({customTypes.length})
                    </button>
                  ) : null}
                  {isPg ? (
                    <button
                      type="button"
                      className={
                        "dbm-pill-btn" + (view === "extensions" ? " dbm-pill-active" : "")
                      }
                      onClick={function () {
                        setError(null);
                        setView("extensions");
                      }}
                    >
                      Extensões
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={
                      "dbm-pill-btn" + (view === "backups" ? " dbm-pill-active" : "")
                    }
                    onClick={function () {
                      setError(null);
                      setView("backups");
                    }}
                  >
                    Backups
                  </button>
                  <button
                    type="button"
                    className={
                      "dbm-pill-btn" + (view === "console" ? " dbm-pill-active" : "")
                    }
                    onClick={function () {
                      setError(null);
                      setView("console");
                    }}
                  >
                    Console &amp; Explain
                  </button>
                  <button
                    type="button"
                    className={
                      "dbm-pill-btn" + (view === "connection" ? " dbm-pill-active" : "")
                    }
                    onClick={function () {
                      setError(null);
                      setView("connection");
                    }}
                  >
                    Conexão
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className={
                      "dbm-pill-btn" + (view === "databases" ? " dbm-pill-active" : "")
                    }
                    onClick={goToDatabases}
                  >
                    Bancos ({databases.length})
                  </button>
                  <button
                    type="button"
                    className={
                      "dbm-pill-btn" + (view === "console" ? " dbm-pill-active" : "")
                    }
                    onClick={function () {
                      setError(null);
                      setView("console");
                    }}
                  >
                    Console &amp; Explain
                  </button>
                  <button
                    type="button"
                    className={
                      "dbm-pill-btn" + (view === "connection" ? " dbm-pill-active" : "")
                    }
                    onClick={function () {
                      setError(null);
                      setView("connection");
                    }}
                  >
                    Conexão
                  </button>
                </>
              )}
            </div>
          </div>

          {/* ========================
              PÁGINA 1: BANCOS DE DADOS
             ======================== */}
          {view === "databases" ? (
            <div>
              <div className="module-header clearfix">
                <div className="dbm-head-left">
                  <h2 className="module-title">Bancos de Dados</h2>

                </div>
                <div className="dbm-toolbar-right">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={loadingDbs}
                    onClick={function () {
                      loadDatabases();
                    }}
                  >
                    {loadingDbs ? "Atualizando..." : "Atualizar"}
                  </button>
                </div>
              </div>

              {!isRedis ? (
                <form className="dbm-inline-bar clearfix" onSubmit={handleCreateDb}>
                  <input
                    type="text"
                    className="form-input dbm-inline-input"
                    placeholder="Nome do novo banco de dados..."
                    value={newDbName}
                    onChange={function (e) {
                      setNewDbName(e.target.value);
                    }}
                    disabled={busyDb}
                  />
                  <button
                    type="submit"
                    className="btn btn-primary dbm-inline-btn"
                    disabled={busyDb || !newDbName.trim()}
                  >
                    {busyDb ? "Criando..." : "+ Criar Banco"}
                  </button>
                </form>
              ) : null}

              {loadingDbs && databases.length === 0 ? (
                <div className="ws-service-empty">Carregando bancos de dados...</div>
              ) : databases.length === 0 ? (
                <div className="ws-service-empty">
                  Nenhum banco encontrado neste serviço.
                </div>
              ) : (
                <div className="table-scroll">
                  <table className="stats-table">
                    <thead>
                      <tr>
                        <th>Banco de Dados</th>
                        <th>Acessar</th>
                        <th className="ws-col-actions">Gerenciar</th>
                      </tr>
                    </thead>
                    <tbody>
                      {databases.map(function (dbName) {
                        var isDefault = Boolean(
                          currentStatus.credentials &&
                            (isRedis
                              ? dbName === "db" + currentStatus.credentials.defaultDatabase
                              : dbName === currentStatus.credentials.defaultDatabase)
                        );
                        var isEditing = renamingDb === dbName;
                        var isConfirming = confirmDeleteDb === dbName;

                        return (
                          <tr key={dbName}>
                            <td>
                              {isEditing ? (
                                <div className="ws-actions-inline">
                                  <input
                                    type="text"
                                    className="form-input dbm-tbl-input dbm-rename-inline"
                                    value={renameDbValue}
                                    onChange={function (e) {
                                      setRenameDbValue(e.target.value);
                                    }}
                                    disabled={busyDb}
                                    autoFocus
                                  />
                                  <button
                                    type="button"
                                    className="btn btn-primary btn-xs"
                                    disabled={busyDb}
                                    onClick={function () {
                                      handleRenameDb(dbName);
                                    }}
                                  >
                                    Salvar
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-xs"
                                    onClick={function () {
                                      setRenamingDb(null);
                                    }}
                                  >
                                    Cancelar
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  className="dbm-table-name-link"
                                  onClick={function () {
                                    openDatabaseView(dbName, "tables");
                                  }}
                                >
                                  <strong>{dbName}</strong>
                                  {isDefault ? (
                                    <span className="dbm-auto-pill">PADRÃO</span>
                                  ) : null}
                                </button>
                              )}
                            </td>

                            <td>
                              <div className="ws-actions-inline">
                                <button
                                  type="button"
                                  className="btn btn-primary btn-xs"
                                  onClick={function () {
                                    openDatabaseView(dbName, "tables");
                                  }}
                                >
                                  {currentStatus.entityLabel}
                                </button>
                                {isSql ? (
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-xs"
                                    onClick={function () {
                                      openDatabaseView(dbName, "types");
                                    }}
                                  >
                                    Tipos / Enums
                                  </button>
                                ) : null}
                                {isPg ? (
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-xs"
                                    onClick={function () {
                                      openDatabaseView(dbName, "extensions");
                                    }}
                                  >
                                    Extensões
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-xs"
                                  onClick={function () {
                                    openDatabaseView(dbName, "backups");
                                  }}
                                >
                                  Backups
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-xs"
                                  onClick={function () {
                                    openDatabaseView(dbName, "console");
                                  }}
                                >
                                  Console
                                </button>
                              </div>
                            </td>

                            <td className="ws-col-actions">
                              {isConfirming ? (
                                <div className="ws-actions-inline">
                                  <button
                                    type="button"
                                    className="btn btn-danger btn-xs"
                                    disabled={busyDb}
                                    onClick={function () {
                                      handleDeleteDb(dbName);
                                    }}
                                  >
                                    {isRedis ? "Limpar" : "Confirmar"}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-xs"
                                    onClick={function () {
                                      setConfirmDeleteDb(null);
                                    }}
                                  >
                                    Cancelar
                                  </button>
                                </div>
                              ) : (
                                <div className="ws-actions-inline">
                                  {!isRedis ? (
                                    <button
                                      type="button"
                                      className="btn btn-secondary btn-xs"
                                      onClick={function () {
                                        setConfirmDeleteDb(null);
                                        setRenamingDb(dbName);
                                        setRenameDbValue(dbName);
                                      }}
                                    >
                                      Renomear
                                    </button>
                                  ) : null}
                                  <button
                                    type="button"
                                    className="btn btn-danger-outline btn-xs"
                                    onClick={function () {
                                      setRenamingDb(null);
                                      setConfirmDeleteDb(dbName);
                                    }}
                                  >
                                    {isRedis ? "Limpar" : "Excluir"}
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
          ) : null}

          {/* ========================
              PÁGINA 2: TABELAS / COLLECTIONS / CHAVES (dentro de selectedDb)
             ======================== */}
          {view === "tables" && selectedDb ? (
            <div>
              <div className="module-header clearfix">
                <div className="dbm-head-left">
                  <h2 className="module-title">
                    {currentStatus.entityLabel} em <code>{selectedDb}</code>
                  </h2>
                </div>
                <div className="dbm-toolbar-right ws-actions-inline">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={function () {
                      setError(null);
                      setShowCreateTable(!showCreateTable);
                    }}
                  >
                    {showCreateTable
                      ? "Fechar Criador"
                      : "+ Nova " +
                        (isMongo ? "Collection" : isRedis ? "Chave" : "Tabela")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={loadingTables}
                    onClick={function () {
                      loadTables(selectedDb);
                    }}
                  >
                    {loadingTables ? "Atualizando..." : "Atualizar"}
                  </button>
                </div>
              </div>

              {/* Criador de Nova Tabela */}
              {showCreateTable ? (
                <form className="dbm-inline-editor" onSubmit={handleCreateTable}>
                  <h4 className="dbm-editor-title">
                    Criar {isMongo ? "Collection" : isRedis ? "Chave" : "Nova Tabela"} em{" "}
                    <code>{selectedDb}</code>
                  </h4>

                  <div className="form-group">
                    <label className="form-label">Nome</label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder={
                        isMongo
                          ? "Ex.: produtos"
                          : isRedis
                            ? "Ex.: session:123"
                            : "Ex.: usuarios, pedidos"
                      }
                      value={newTableName}
                      onChange={function (e) {
                        setNewTableName(e.target.value);
                      }}
                      disabled={busyTable}
                      autoFocus
                    />
                  </div>

                  {isSql ? (
                    <div className="form-group">
                      <label className="form-label">Colunas Iniciais</label>
                      <div className="table-scroll">
                        <table className="stats-table">
                          <thead>
                            <tr>
                              <th>Coluna</th>
                              <th>Tipo</th>
                              <th>Default</th>
                              <th>PK</th>
                              <th>Auto</th>
                              <th>NULL</th>
                              <th>UQ</th>
                              <th></th>
                            </tr>
                          </thead>
                          <tbody>
                            {newTableCols.map(function (col, cIdx) {
                              return (
                                <tr key={String(cIdx)}>
                                  <td>
                                    <input
                                      type="text"
                                      className="form-input dbm-tbl-input"
                                      value={col.name}
                                      onChange={function (e) {
                                        var v = e.target.value;
                                        setNewTableCols(function (prev) {
                                          return prev.map(function (item, i) {
                                            return i === cIdx ? { ...item, name: v } : item;
                                          });
                                        });
                                      }}
                                    />
                                  </td>
                                  <td>
                                    <select
                                      className="form-input dbm-tbl-input"
                                      value={col.type}
                                      onChange={function (e) {
                                        var v = e.target.value;
                                        setNewTableCols(function (prev) {
                                          return prev.map(function (item, i) {
                                            return i === cIdx ? { ...item, type: v } : item;
                                          });
                                        });
                                      }}
                                    >
                                      {sqlTypeGroups.map(function (grp) {
                                        return (
                                          <optgroup label={grp.label} key={grp.label}>
                                            {grp.options.map(function (opt) {
                                              return (
                                                <option key={opt.value} value={opt.value}>
                                                  {opt.label}
                                                </option>
                                              );
                                            })}
                                          </optgroup>
                                        );
                                      })}
                                    </select>
                                  </td>
                                  <td>
                                    <input
                                      type="text"
                                      className="form-input dbm-tbl-input"
                                      placeholder="-"
                                      value={col.defaultValue}
                                      onChange={function (e) {
                                        var v = e.target.value;
                                        setNewTableCols(function (prev) {
                                          return prev.map(function (item, i) {
                                            return i === cIdx
                                              ? { ...item, defaultValue: v }
                                              : item;
                                          });
                                        });
                                      }}
                                    />
                                  </td>
                                  <td>
                                    <input
                                      type="checkbox"
                                      checked={col.primaryKey}
                                      onChange={function (e) {
                                        var v = e.target.checked;
                                        setNewTableCols(function (prev) {
                                          return prev.map(function (item, i) {
                                            return i === cIdx
                                              ? {
                                                  ...item,
                                                  primaryKey: v,
                                                  nullable: v ? false : item.nullable,
                                                }
                                              : item;
                                          });
                                        });
                                      }}
                                    />
                                  </td>
                                  <td>
                                    <input
                                      type="checkbox"
                                      checked={col.autoIncrement}
                                      onChange={function (e) {
                                        var v = e.target.checked;
                                        setNewTableCols(function (prev) {
                                          return prev.map(function (item, i) {
                                            return i === cIdx
                                              ? { ...item, autoIncrement: v }
                                              : item;
                                          });
                                        });
                                      }}
                                    />
                                  </td>
                                  <td>
                                    <input
                                      type="checkbox"
                                      checked={col.nullable}
                                      disabled={col.primaryKey}
                                      onChange={function (e) {
                                        var v = e.target.checked;
                                        setNewTableCols(function (prev) {
                                          return prev.map(function (item, i) {
                                            return i === cIdx ? { ...item, nullable: v } : item;
                                          });
                                        });
                                      }}
                                    />
                                  </td>
                                  <td>
                                    <input
                                      type="checkbox"
                                      checked={col.unique}
                                      onChange={function (e) {
                                        var v = e.target.checked;
                                        setNewTableCols(function (prev) {
                                          return prev.map(function (item, i) {
                                            return i === cIdx ? { ...item, unique: v } : item;
                                          });
                                        });
                                      }}
                                    />
                                  </td>
                                  <td>
                                    {newTableCols.length > 1 ? (
                                      <button
                                        type="button"
                                        className="dbm-field-remove"
                                        onClick={function () {
                                          setNewTableCols(function (prev) {
                                            return prev.filter(function (_, i) {
                                              return i !== cIdx;
                                            });
                                          });
                                        }}
                                      >
                                        ×
                                      </button>
                                    ) : null}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                      <div className="dbm-add-col-bar">
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          onClick={function () {
                            setNewTableCols(function (prev) {
                              return prev.concat([
                                {
                                  name: "",
                                  type: "VARCHAR(255)",
                                  nullable: true,
                                  primaryKey: false,
                                  autoIncrement: false,
                                  unique: false,
                                  defaultValue: "",
                                },
                              ]);
                            });
                          }}
                        >
                          + Adicionar Coluna
                        </button>
                      </div>
                    </div>
                  ) : null}

                  <div className="ws-form-actions">
                    <button
                      type="submit"
                      className="btn btn-primary btn-sm"
                      disabled={busyTable || !newTableName.trim()}
                    >
                      {busyTable ? "Criando..." : "Criar"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={function () {
                        setShowCreateTable(false);
                      }}
                    >
                      Cancelar
                    </button>
                  </div>
                </form>
              ) : null}

              {loadingTables && tables.length === 0 ? (
                <div className="ws-service-empty">
                  Carregando {currentStatus.entityLabel.toLowerCase()}...
                </div>
              ) : tables.length === 0 ? (
                <div className="ws-service-empty">
                  Nenhuma {isMongo ? "collection" : isRedis ? "chave" : "tabela"} encontrada
                  em <code>{selectedDb}</code>. Clique no botão acima para criar.
                </div>
              ) : (
                <div className="table-scroll">
                  <table className="stats-table">
                    <thead>
                      <tr>
                        <th>Nome</th>
                        <th>Acessar</th>
                        <th className="ws-col-actions">Gerenciar</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tables.map(function (tbl) {
                        var isEditing = renamingTable === tbl;
                        var isConfirming = confirmDeleteTable === tbl;

                        return (
                          <tr key={tbl}>
                            <td>
                              {isEditing ? (
                                <div className="ws-actions-inline">
                                  <input
                                    type="text"
                                    className="form-input dbm-tbl-input dbm-rename-inline"
                                    value={renameTableValue}
                                    onChange={function (e) {
                                      setRenameTableValue(e.target.value);
                                    }}
                                    disabled={busyTable}
                                    autoFocus
                                  />
                                  <button
                                    type="button"
                                    className="btn btn-primary btn-xs"
                                    disabled={busyTable}
                                    onClick={function () {
                                      handleRenameTable(tbl);
                                    }}
                                  >
                                    Salvar
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-xs"
                                    onClick={function () {
                                      setRenamingTable(null);
                                    }}
                                  >
                                    Cancelar
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  className="dbm-table-name-link"
                                  onClick={function () {
                                    openTableView(tbl, "rows");
                                  }}
                                >
                                  <strong>{tbl}</strong>
                                </button>
                              )}
                            </td>

                            <td>
                              <div className="ws-actions-inline">
                                <button
                                  type="button"
                                  className="btn btn-primary btn-xs"
                                  onClick={function () {
                                    openTableView(tbl, "rows");
                                  }}
                                >
                                  Registros
                                </button>
                                {!isRedis ? (
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-xs"
                                    onClick={function () {
                                      openTableView(tbl, "structure");
                                    }}
                                  >
                                    Estrutura
                                  </button>
                                ) : null}
                              </div>
                            </td>

                            <td className="ws-col-actions">
                              {isConfirming ? (
                                <div className="ws-actions-inline">
                                  <button
                                    type="button"
                                    className="btn btn-danger btn-xs"
                                    disabled={busyTable}
                                    onClick={function () {
                                      handleDeleteTable(tbl, false);
                                    }}
                                  >
                                    Confirmar
                                  </button>
                                  {isPg ? (
                                    <button
                                      type="button"
                                      className="btn btn-danger-outline btn-xs"
                                      disabled={busyTable}
                                      onClick={function () {
                                        handleDeleteTable(tbl, true);
                                      }}
                                    >
                                      Cascade
                                    </button>
                                  ) : null}
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-xs"
                                    onClick={function () {
                                      setConfirmDeleteTable(null);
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
                                    onClick={function () {
                                      setConfirmDeleteTable(null);
                                      setRenamingTable(tbl);
                                      setRenameTableValue(tbl);
                                    }}
                                  >
                                    Renomear
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-danger-outline btn-xs"
                                    onClick={function () {
                                      setRenamingTable(null);
                                      setConfirmDeleteTable(tbl);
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
          ) : null}

          {/* ========================
              PÁGINA 3: TIPOS & ENUMS (dentro de selectedDb)
             ======================== */}
          {view === "types" && selectedDb ? (
            <DatabaseTypesTab
              apiBase={apiBase}
              engine={currentStatus.engine}
              database={selectedDb}
              customTypes={customTypes}
              loading={loadingTypes}
              onRefresh={function () {
                loadCustomTypes(selectedDb);
              }}
              onTypesChanged={setCustomTypes}
              onError={setError}
              onInfo={setInfoMsg}
            />
          ) : null}

          {/* ========================
              PÁGINA 4: EXTENSÕES POSTGRESQL (dentro de selectedDb)
             ======================== */}
          {view === "extensions" && selectedDb && isPg ? (
            <PostgresExtensionsTab
              apiBase={apiBase}
              database={selectedDb}
              onError={setError}
              onInfo={setInfoMsg}
            />
          ) : null}

          {/* ========================
              PÁGINA 4B: BACKUPS & DUMPS (dentro de selectedDb)
             ======================== */}
          {view === "backups" && selectedDb ? (
            <DatabaseBackupsTab
              workspaceId={currentStatus.workspaceId}
              apiBase={apiBase}
              engine={currentStatus.engine}
              database={selectedDb}
              onError={setError}
              onInfo={setInfoMsg}
              onDatabaseRestored={function () {
                loadTables(selectedDb);
                loadCustomTypes(selectedDb);
              }}
            />
          ) : null}

          {/* ========================
              PÁGINA 5: REGISTROS DA TABELA (SELECT + Filtros + CRUD)
             ======================== */}
          {view === "rows" && selectedDb && selectedTable ? (
            <TableDataTab
              apiBase={apiBase}
              engine={currentStatus.engine}
              database={selectedDb}
              table={selectedTable}
              onError={setError}
              onInfo={setInfoMsg}
              onTableDeleted={function () {
                setSelectedTable("");
                setView("tables");
                loadTables(selectedDb);
              }}
            />
          ) : null}

          {/* ========================
              PÁGINA 6: ESTRUTURA DA TABELA (Colunas, FKs, Unique Keys, Índices)
             ======================== */}
          {view === "structure" && selectedDb && selectedTable ? (
            <TableStructureTab
              apiBase={apiBase}
              engine={currentStatus.engine}
              database={selectedDb}
              table={selectedTable}
              tables={tables}
              customTypes={customTypes}
              onError={setError}
              onInfo={setInfoMsg}
            />
          ) : null}

          {/* ========================
              PÁGINA 7: CONSOLE & EXPLAIN / ANALYZE
             ======================== */}
          {view === "console" ? (
            <QueryConsoleTab
              apiBase={apiBase}
              engine={currentStatus.engine}
              databases={databases}
              selectedDb={selectedDb}
              selectedTable={selectedTable}
              onSelectDb={setSelectedDb}
              onError={setError}
              onInfo={setInfoMsg}
            />
          ) : null}

          {/* ========================
              PÁGINA 8: CONEXÃO & CREDENCIAIS
             ======================== */}
          {view === "connection" && currentStatus.credentials ? (
            <div>
              <div className="module-header clearfix">
                <h2 className="module-title">
                  Credenciais de Acesso Interno ({currentStatus.networkName})
                </h2>
              </div>

              <div className="ws-detail-row clearfix">
                <span className="ws-detail-key">Host (Network Alias)</span>
                <code className="ws-detail-val ws-code">
                  {currentStatus.credentials.host}
                </code>
              </div>
              <div className="ws-detail-row clearfix">
                <span className="ws-detail-key">Porta</span>
                <code className="ws-detail-val ws-code">
                  {currentStatus.credentials.port}
                </code>
              </div>
              <div className="ws-detail-row clearfix">
                <span className="ws-detail-key">Usuário</span>
                <code className="ws-detail-val ws-code">
                  {currentStatus.credentials.username}
                </code>
              </div>
              <div className="ws-detail-row clearfix">
                <span className="ws-detail-key">Senha</span>
                <span className="ws-detail-val">
                  <code className="ws-code">
                    {showPass
                      ? currentStatus.credentials.password
                      : "••••••••••••••••"}
                  </code>{" "}
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    onClick={function () {
                      setShowPass(!showPass);
                    }}
                  >
                    {showPass ? "Ocultar" : "Mostrar"}
                  </button>
                </span>
              </div>
              <div className="ws-detail-row clearfix">
                <span className="ws-detail-key">Banco Padrão</span>
                <code className="ws-detail-val ws-code">
                  {currentStatus.credentials.defaultDatabase}
                </code>
              </div>
              <div className="ws-detail-row clearfix">
                <span className="ws-detail-key">Connection URI</span>
                <code className="ws-detail-val ws-code">
                  {showPass
                    ? buildConnectionUri(currentStatus)
                    : buildConnectionUri(currentStatus).replace(
                        currentStatus.credentials.password,
                        "********"
                      )}
                </code>
              </div>
              <div className="ws-detail-row clearfix">
                <span className="ws-detail-key">Container / Imagem</span>
                <span className="ws-detail-val">
                  <code className="ws-code">{currentStatus.containerName}</code> (
                  {currentStatus.image})
                </span>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

export default (
  <Page
    url="/workspaces/:id/services/databases/:engine"
    route={async (params) => {
      var initialStatus: DatabaseServiceStatus | null = null;
      var initialDatabases: string[] = [];
      var initialError: string | null = null;

      try {
        var res = await api.get<ApiEnvelope<DatabaseServiceStatus>>(
          "/workspaces/" + params.id + "/databases/" + params.engine
        );
        if (res && res.data) {
          initialStatus = res.data;
          if (res.data.running) {
            try {
              var dbsRes = await api.get<ApiEnvelope<string[]>>(
                "/workspaces/" +
                  params.id +
                  "/databases/" +
                  params.engine +
                  "/databases"
              );
              if (dbsRes && Array.isArray(dbsRes.data)) {
                initialDatabases = dbsRes.data;
              }
            } catch {
              initialDatabases = [];
            }
          }
        }
      } catch (err: any) {
        if (!isAbortError(err)) {
          initialError =
            err && err.message ? err.message : "Erro ao carregar serviço de banco.";
        }
      }

      return function WorkspaceDatabaseServicePage() {
        return (
          <DatabaseServiceView
            initialStatus={initialStatus}
            initialDatabases={initialDatabases}
            initialError={initialError}
            workspaceId={params.id}
          />
        );
      };
    }}
  />
);
