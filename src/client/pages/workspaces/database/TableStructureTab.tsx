import React, { useEffect, useState } from "react";
import { api, isAbortError } from "../../../lib/api";
import type { ApiEnvelope, WorkspaceDatabaseEngine } from "../types";
import {
  getSqlTypeOptionGroups,
  type DatabaseCustomType,
  type TableColumnMeta,
  type TableForeignKeyMeta,
  type TableIndexMeta,
  type TableSchemaDetails,
  type TableUniqueKeyMeta,
} from "./types";

interface TableStructureTabProps {
  apiBase: string;
  engine: WorkspaceDatabaseEngine;
  database: string;
  table: string;
  tables: string[];
  customTypes: DatabaseCustomType[];
  onError: (msg: string | null) => void;
  onInfo: (msg: string | null) => void;
  onSchemaChanged?: () => void;
}

type StructureSubTab = "columns" | "relations" | "uniques" | "indexes";

var FK_ACTION_OPTIONS = ["NO ACTION", "RESTRICT", "CASCADE", "SET NULL", "SET DEFAULT"];

export function TableStructureTab(props: TableStructureTabProps) {
  const [subTab, setSubTab] = useState<StructureSubTab>("columns");
  const [schema, setSchema] = useState<TableSchemaDetails | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  // Adicionar Coluna
  const [colName, setColName] = useState("");
  const [colTypePreset, setColTypePreset] = useState("VARCHAR(255)");
  const [colTypeCustom, setColTypeCustom] = useState("");
  const [colNullable, setColNullable] = useState(true);
  const [colUnique, setColUnique] = useState(false);
  const [colDefault, setColDefault] = useState("");

  // Editar Coluna
  const [editingCol, setEditingCol] = useState<TableColumnMeta | null>(null);
  const [editColName, setEditColName] = useState("");
  const [editColType, setEditColType] = useState("");
  const [editColNullable, setEditColNullable] = useState(true);
  const [editColDefault, setEditColDefault] = useState("");
  const [editColDropDefault, setEditColDropDefault] = useState(false);

  // Relações (FK)
  const [editingFk, setEditingFk] = useState<TableForeignKeyMeta | null>(null);
  const [fkName, setFkName] = useState("");
  const [fkCol, setFkCol] = useState("");
  const [fkRefTable, setFkRefTable] = useState("");
  const [fkRefCols, setFkRefCols] = useState<string[]>([]);
  const [fkRefCol, setFkRefCol] = useState("id");
  const [fkOnDelete, setFkOnDelete] = useState("NO ACTION");
  const [fkOnUpdate, setFkOnUpdate] = useState("NO ACTION");

  // Unique Keys
  const [editingUq, setEditingUq] = useState<TableUniqueKeyMeta | null>(null);
  const [uqName, setUqName] = useState("");
  const [uqCols, setUqCols] = useState<string[]>([]);

  // Índices
  const [editingIdx, setEditingIdx] = useState<TableIndexMeta | null>(null);
  const [idxName, setIdxName] = useState("");
  const [idxCols, setIdxCols] = useState<string[]>([]);
  const [idxUnique, setIdxUnique] = useState(false);
  const [idxMethod, setIdxMethod] = useState(props.engine === "postgres" ? "btree" : "BTREE");

  const [confirmDropKey, setConfirmDropKey] = useState<string | null>(null);

  var isMongo = props.engine === "mongodb";
  var isRedis = props.engine === "redis";
  var isPg = props.engine === "postgres";

  function loadSchema() {
    if (!props.apiBase || !props.database || !props.table) return;
    setLoading(true);
    api
      .get<ApiEnvelope<TableSchemaDetails>>(props.apiBase + "/schema", {
        params: { db: props.database, table: props.table },
      })
      .then(function (res) {
        if (res && res.data) {
          setSchema(res.data);
          if (res.data.columns.length > 0 && !fkCol) {
            setFkCol(res.data.columns[0].name);
          }
        }
        setLoading(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        props.onError(err && err.message ? err.message : "Erro ao carregar estrutura.");
        setLoading(false);
      });
  }

  useEffect(
    function () {
      setEditingCol(null);
      setEditingFk(null);
      setEditingUq(null);
      setEditingIdx(null);
      setConfirmDropKey(null);
      if (isMongo && subTab === "relations") {
        setSubTab("indexes");
      }
      loadSchema();
    },
    [props.apiBase, props.database, props.table]
  );

  // Carrega colunas da tabela referenciada para o dropdown de FK
  useEffect(
    function () {
      if (!fkRefTable || isMongo || isRedis) {
        setFkRefCols([]);
        return;
      }
      api
        .get<ApiEnvelope<TableSchemaDetails>>(props.apiBase + "/schema", {
          params: { db: props.database, table: fkRefTable },
        })
        .then(function (res) {
          if (res && res.data && Array.isArray(res.data.columns)) {
            var cols = res.data.columns.map(function (c) {
              return c.name;
            });
            setFkRefCols(cols);
            if (cols.length > 0 && cols.indexOf(fkRefCol) === -1) {
              setFkRefCol(cols[0]);
            }
          }
        })
        .catch(function () {
          setFkRefCols([]);
        });
    },
    [props.apiBase, props.database, fkRefTable]
  );

  useEffect(
    function () {
      if (!fkRefTable && props.tables.length > 0) {
        var other =
          props.tables.find(function (t) {
            return t !== props.table;
          }) || props.tables[0];
        setFkRefTable(other);
      }
    },
    [props.tables, props.table]
  );

  function mutateSchema(action: Record<string, unknown>, successMsg: string, onDone?: () => void) {
    setSaving(true);
    props.onError(null);
    props.onInfo(null);

    api
      .post<ApiEnvelope<TableSchemaDetails>>(props.apiBase + "/schema", {
        db: props.database,
        table: props.table,
        action: action,
      })
      .then(function (res) {
        if (res && res.data) {
          setSchema(res.data);
        }
        setConfirmDropKey(null);
        props.onInfo(successMsg);
        if (onDone) onDone();
        if (props.onSchemaChanged) props.onSchemaChanged();
        setSaving(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        props.onError(err && err.message ? err.message : "Erro ao alterar estrutura.");
        setSaving(false);
      });
  }

  function toggleColumnInList(list: string[], col: string, setter: (next: string[]) => void) {
    if (list.indexOf(col) !== -1) {
      setter(
        list.filter(function (c) {
          return c !== col;
        })
      );
    } else {
      setter(list.concat([col]));
    }
  }

  function handleAddColumn(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    var clean = colName.trim();
    if (!clean) return;
    var finalType = colTypePreset === "__custom__" ? colTypeCustom.trim() : colTypePreset;
    if (!finalType) {
      props.onError("Informe o tipo SQL da coluna.");
      return;
    }

    mutateSchema(
      {
        op: "add_column",
        name: clean,
        type: finalType,
        nullable: colNullable,
        unique: colUnique,
        defaultValue: colDefault.trim() || undefined,
      },
      'Coluna "' + clean + '" adicionada.',
      function () {
        setColName("");
        setColDefault("");
        setColUnique(false);
      }
    );
  }

  function startEditColumn(c: TableColumnMeta) {
    setEditingCol(c);
    setEditColName(c.name);
    setEditColType(c.enumTypeName ? '"' + c.enumTypeName + '"' : c.rawType);
    setEditColNullable(c.nullable);
    setEditColDefault(c.defaultValue || "");
    setEditColDropDefault(false);
    props.onError(null);
  }

  function handleSaveEditColumn(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingCol) return;

    var action: Record<string, unknown> = {
      op: "edit_column",
      oldName: editingCol.name,
      nullable: editColNullable,
      dropDefault: editColDropDefault,
    };
    if (editColName.trim() && editColName.trim() !== editingCol.name) {
      action.newName = editColName.trim();
    }
    var origType = editingCol.enumTypeName ? '"' + editingCol.enumTypeName + '"' : editingCol.rawType;
    if (editColType.trim() && editColType.trim() !== origType) {
      action.type = editColType.trim();
    }
    if (!editColDropDefault && editColDefault.trim() !== (editingCol.defaultValue || "")) {
      action.defaultValue = editColDefault.trim();
    }

    mutateSchema(action, 'Coluna "' + (editColName.trim() || editingCol.name) + '" atualizada.', function () {
      setEditingCol(null);
    });
  }

  function handleSaveFk(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!fkCol || !fkRefTable || !fkRefCol) {
      props.onError("Selecione coluna local, tabela de destino e coluna de destino.");
      return;
    }

    var action: Record<string, unknown> = editingFk
      ? {
          op: "edit_fk",
          oldName: editingFk.name,
          name: fkName.trim() || editingFk.name,
          column: fkCol,
          refTable: fkRefTable,
          refColumn: fkRefCol,
          onDelete: fkOnDelete,
          onUpdate: fkOnUpdate,
        }
      : {
          op: "add_fk",
          name: fkName.trim() || undefined,
          column: fkCol,
          refTable: fkRefTable,
          refColumn: fkRefCol,
          onDelete: fkOnDelete,
          onUpdate: fkOnUpdate,
        };

    mutateSchema(
      action,
      editingFk ? "Relação (Foreign Key) atualizada." : "Relação (Foreign Key) criada.",
      function () {
        setEditingFk(null);
        setFkName("");
      }
    );
  }

  function handleSaveUnique(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (uqCols.length === 0) {
      props.onError("Selecione ao menos uma coluna para a Unique Key.");
      return;
    }

    var action: Record<string, unknown> = editingUq
      ? {
          op: "edit_unique",
          oldName: editingUq.name,
          name: uqName.trim() || editingUq.name,
          columns: uqCols,
        }
      : {
          op: "add_unique",
          name: uqName.trim() || undefined,
          columns: uqCols,
        };

    mutateSchema(
      action,
      editingUq ? "Unique Key atualizada." : "Unique Key criada.",
      function () {
        setEditingUq(null);
        setUqName("");
        setUqCols([]);
      }
    );
  }

  function handleSaveIndex(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (idxCols.length === 0) {
      props.onError("Selecione ao menos uma coluna para o índice.");
      return;
    }

    var action: Record<string, unknown> = editingIdx
      ? {
          op: "edit_index",
          oldName: editingIdx.name,
          name: idxName.trim() || editingIdx.name,
          columns: idxCols,
          unique: idxUnique,
          method: idxMethod,
        }
      : {
          op: "add_index",
          name: idxName.trim() || undefined,
          columns: idxCols,
          unique: idxUnique,
          method: idxMethod,
        };

    mutateSchema(
      action,
      editingIdx ? "Índice atualizado." : "Índice criado.",
      function () {
        setEditingIdx(null);
        setIdxName("");
        setIdxCols([]);
        setIdxUnique(false);
      }
    );
  }

  if (isRedis) {
    return (
      <div className="ws-service-empty">
        Redis é um banco chave-valor e não utiliza estrutura de colunas, relações ou índices SQL.
      </div>
    );
  }

  var columns = schema ? schema.columns : [];
  var foreignKeys = schema ? schema.foreignKeys : [];
  var uniqueKeys = schema ? schema.uniqueKeys : [];
  var indexes = schema ? schema.indexes : [];
  var typeGroups = getSqlTypeOptionGroups(props.engine, props.customTypes);

  return (
    <div>
      <div className="module-header clearfix">
        <div className="dbm-head-left">
          <h3 className="module-title">
            Estrutura de <code>{props.table}</code>
          </h3>
        </div>
        <div className="dbm-toolbar-right">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading}
            onClick={loadSchema}
          >
            {loading ? "Atualizando..." : "Atualizar"}
          </button>
        </div>
      </div>

      {/* Sub-abas da Estrutura */}
      <div className="dbm-subtabs clearfix">
        <button
          type="button"
          className={"dbm-subtab-btn" + (subTab === "columns" ? " dbm-subtab-active" : "")}
          onClick={function () {
            setSubTab("columns");
          }}
        >
          Colunas ({columns.length})
        </button>
        {!isMongo ? (
          <button
            type="button"
            className={"dbm-subtab-btn" + (subTab === "relations" ? " dbm-subtab-active" : "")}
            onClick={function () {
              setSubTab("relations");
            }}
          >
            Relações / FK ({foreignKeys.length})
          </button>
        ) : null}
        <button
          type="button"
          className={"dbm-subtab-btn" + (subTab === "uniques" ? " dbm-subtab-active" : "")}
          onClick={function () {
            setSubTab("uniques");
          }}
        >
          Unique Keys ({uniqueKeys.length})
        </button>
        <button
          type="button"
          className={"dbm-subtab-btn" + (subTab === "indexes" ? " dbm-subtab-active" : "")}
          onClick={function () {
            setSubTab("indexes");
          }}
        >
          Índices ({indexes.length})
        </button>
      </div>

      {loading && !schema ? (
        <div className="ws-service-empty">Carregando estrutura da tabela...</div>
      ) : null}

      {/* ========================
          SUB-ABA: COLUNAS
         ======================== */}
      {subTab === "columns" ? (
        <div>
          {!isMongo ? (
            <form className="dbm-inline-editor" onSubmit={handleAddColumn}>
              <h4 className="dbm-editor-title">Adicionar Campo / Coluna</h4>
              <div className="row clearfix">
                <div className="col-4">
                  <div className="form-group">
                    <label className="form-label">Nome da Coluna</label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder="Ex.: status, email, preco"
                      value={colName}
                      onChange={function (e) {
                        setColName(e.target.value);
                      }}
                      disabled={saving}
                    />
                  </div>
                </div>
                <div className="col-4">
                  <div className="form-group">
                    <label className="form-label">Tipo (inclui Enums criados)</label>
                    <select
                      className="form-input"
                      value={colTypePreset}
                      onChange={function (e) {
                        setColTypePreset(e.target.value);
                      }}
                      disabled={saving}
                    >
                      {typeGroups.map(function (grp) {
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
                      <option value="__custom__">-- Tipo SQL personalizado... --</option>
                    </select>
                  </div>
                </div>
                <div className="col-4">
                  <div className="form-group">
                    <label className="form-label">Default (opcional)</label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder="Ex.: 'ativo', 0, now()"
                      value={colDefault}
                      onChange={function (e) {
                        setColDefault(e.target.value);
                      }}
                      disabled={saving}
                    />
                  </div>
                </div>
                <div className="col-4">
                  <div className="form-group">
                    <label className="form-label">Opções</label>
                    <div className="dbm-check-group">
                      <label className="dbm-check-inline">
                        <input
                          type="checkbox"
                          checked={colNullable}
                          onChange={function (e) {
                            setColNullable(e.target.checked);
                          }}
                        />{" "}
                        NULL
                      </label>
                      <label className="dbm-check-inline">
                        <input
                          type="checkbox"
                          checked={colUnique}
                          onChange={function (e) {
                            setColUnique(e.target.checked);
                          }}
                        />{" "}
                        UNIQUE
                      </label>
                    </div>
                  </div>
                </div>
              </div>

              {colTypePreset === "__custom__" ? (
                <div className="form-group">
                  <label className="form-label">Tipo SQL Personalizado</label>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="Ex.: VARCHAR(64), NUMERIC(10,4), ENUM('a','b'), meu_enum"
                    value={colTypeCustom}
                    onChange={function (e) {
                      setColTypeCustom(e.target.value);
                    }}
                    disabled={saving}
                  />
                </div>
              ) : null}

              <div className="ws-form-actions">
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={saving || !colName.trim()}
                >
                  {saving ? "Adicionando..." : "+ Adicionar Coluna"}
                </button>
              </div>
            </form>
          ) : (
            <p className="module-desc app-module-note">
              Collections MongoDB são dinâmicas (schemaless). Os campos abaixo foram detectados
              nos documentos existentes — adicione ou altere campos diretamente ao editar
              registros.
            </p>
          )}

          {/* Edição de coluna */}
          {editingCol ? (
            <form className="dbm-inline-editor" onSubmit={handleSaveEditColumn}>
              <h4 className="dbm-editor-title">
                Editar Coluna: <code>{editingCol.name}</code>
              </h4>
              <div className="row clearfix">
                <div className="col-4">
                  <div className="form-group">
                    <label className="form-label">Nome</label>
                    <input
                      type="text"
                      className="form-input"
                      value={editColName}
                      onChange={function (e) {
                        setEditColName(e.target.value);
                      }}
                      disabled={saving}
                    />
                  </div>
                </div>
                <div className="col-4">
                  <div className="form-group">
                    <label className="form-label">Tipo SQL</label>
                    <input
                      type="text"
                      className="form-input"
                      value={editColType}
                      onChange={function (e) {
                        setEditColType(e.target.value);
                      }}
                      disabled={saving}
                    />
                  </div>
                </div>
                <div className="col-4">
                  <div className="form-group">
                    <label className="form-label">Default</label>
                    <input
                      type="text"
                      className="form-input"
                      value={editColDefault}
                      disabled={saving || editColDropDefault}
                      onChange={function (e) {
                        setEditColDefault(e.target.value);
                      }}
                    />
                  </div>
                </div>
                <div className="col-4">
                  <div className="form-group">
                    <label className="form-label">Opções</label>
                    <div className="dbm-check-group">
                      <label className="dbm-check-inline">
                        <input
                          type="checkbox"
                          checked={editColNullable}
                          onChange={function (e) {
                            setEditColNullable(e.target.checked);
                          }}
                        />{" "}
                        NULL
                      </label>
                      <label className="dbm-check-inline">
                        <input
                          type="checkbox"
                          checked={editColDropDefault}
                          onChange={function (e) {
                            setEditColDropDefault(e.target.checked);
                          }}
                        />{" "}
                        Remover Default
                      </label>
                    </div>
                  </div>
                </div>
              </div>
              <div className="ws-form-actions">
                <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
                  {saving ? "Salvando..." : "Salvar Coluna"}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={function () {
                    setEditingCol(null);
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
                  <th>Coluna</th>
                  <th>Tipo</th>
                  <th>Detecção</th>
                  <th>Nulo</th>
                  <th>Default</th>
                  {!isMongo ? <th className="ws-col-actions">Ações</th> : null}
                </tr>
              </thead>
              <tbody>
                {columns.map(function (c) {
                  var dropKey = "col:" + c.name;
                  return (
                    <tr key={c.name}>
                      <td>
                        <strong>{c.name}</strong>
                        {c.isPrimaryKey ? <span className="dbm-pk-pill">PK</span> : null}
                        {c.isUnique ? <span className="dbm-uq-pill">UQ</span> : null}
                        {c.isAutoIncrement ? <span className="dbm-auto-pill">AUTO</span> : null}
                      </td>
                      <td>
                        <code className="ws-code">{c.rawType}</code>
                      </td>
                      <td>
                        <span className="dbm-type-pill">{c.inputKind.toUpperCase()}</span>
                        {c.enumValues && c.enumValues.length > 0 ? (
                          <div className="dbm-enum-preview">
                            {c.enumValues.join(" | ")}
                          </div>
                        ) : null}
                      </td>
                      <td>{c.nullable ? "Sim" : "NOT NULL"}</td>
                      <td>
                        <code className="ws-code">{c.defaultValue || "-"}</code>
                      </td>
                      {!isMongo ? (
                        <td className="ws-col-actions">
                          {confirmDropKey === dropKey ? (
                            <div className="ws-actions-inline">
                              <button
                                type="button"
                                className="btn btn-danger btn-xs"
                                disabled={saving}
                                onClick={function () {
                                  mutateSchema(
                                    { op: "drop_column", name: c.name },
                                    'Coluna "' + c.name + '" removida.'
                                  );
                                }}
                              >
                                Confirmar
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-xs"
                                onClick={function () {
                                  setConfirmDropKey(null);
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
                                  startEditColumn(c);
                                }}
                              >
                                Editar
                              </button>
                              <button
                                type="button"
                                className="btn btn-danger-outline btn-xs"
                                onClick={function () {
                                  setConfirmDropKey(dropKey);
                                }}
                              >
                                Excluir
                              </button>
                            </div>
                          )}
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {/* ========================
          SUB-ABA: RELAÇÕES (FOREIGN KEYS)
         ======================== */}
      {subTab === "relations" && !isMongo ? (
        <div>
          <form className="dbm-inline-editor" onSubmit={handleSaveFk}>
            <h4 className="dbm-editor-title">
              {editingFk
                ? "Editar Relação (FK): " + editingFk.name
                : "Criar Nova Relação (Foreign Key)"}
            </h4>
            <div className="row clearfix">
              <div className="col-3">
                <div className="form-group">
                  <label className="form-label">Nome (opcional)</label>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="Ex.: fk_pedidos_usuario"
                    value={fkName}
                    onChange={function (e) {
                      setFkName(e.target.value);
                    }}
                    disabled={saving}
                  />
                </div>
              </div>
              <div className="col-3">
                <div className="form-group">
                  <label className="form-label">Coluna Local ({props.table})</label>
                  <select
                    className="form-input"
                    value={fkCol}
                    onChange={function (e) {
                      setFkCol(e.target.value);
                    }}
                    disabled={saving}
                  >
                    {columns.map(function (c) {
                      return (
                        <option key={c.name} value={c.name}>
                          {c.name} ({c.rawType})
                        </option>
                      );
                    })}
                  </select>
                </div>
              </div>
              <div className="col-3">
                <div className="form-group">
                  <label className="form-label">Tabela Referenciada</label>
                  <select
                    className="form-input"
                    value={fkRefTable}
                    onChange={function (e) {
                      setFkRefTable(e.target.value);
                    }}
                    disabled={saving}
                  >
                    {props.tables.map(function (t) {
                      return (
                        <option key={t} value={t}>
                          {t}
                        </option>
                      );
                    })}
                  </select>
                </div>
              </div>
            </div>

            <div className="row clearfix">
              <div className="col-3">
                <div className="form-group">
                  <label className="form-label">Coluna Referenciada</label>
                  {fkRefCols.length > 0 ? (
                    <select
                      className="form-input"
                      value={fkRefCol}
                      onChange={function (e) {
                        setFkRefCol(e.target.value);
                      }}
                      disabled={saving}
                    >
                      {fkRefCols.map(function (rc) {
                        return (
                          <option key={rc} value={rc}>
                            {rc}
                          </option>
                        );
                      })}
                    </select>
                  ) : (
                    <input
                      type="text"
                      className="form-input"
                      value={fkRefCol}
                      onChange={function (e) {
                        setFkRefCol(e.target.value);
                      }}
                      disabled={saving}
                    />
                  )}
                </div>
              </div>
              <div className="col-3">
                <div className="form-group">
                  <label className="form-label">ON DELETE</label>
                  <select
                    className="form-input"
                    value={fkOnDelete}
                    onChange={function (e) {
                      setFkOnDelete(e.target.value);
                    }}
                    disabled={saving}
                  >
                    {FK_ACTION_OPTIONS.map(function (act) {
                      return (
                        <option key={act} value={act}>
                          {act}
                        </option>
                      );
                    })}
                  </select>
                </div>
              </div>
              <div className="col-3">
                <div className="form-group">
                  <label className="form-label">ON UPDATE</label>
                  <select
                    className="form-input"
                    value={fkOnUpdate}
                    onChange={function (e) {
                      setFkOnUpdate(e.target.value);
                    }}
                    disabled={saving}
                  >
                    {FK_ACTION_OPTIONS.map(function (act) {
                      return (
                        <option key={act} value={act}>
                          {act}
                        </option>
                      );
                    })}
                  </select>
                </div>
              </div>
            </div>

            <div className="ws-form-actions">
              <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
                {saving
                  ? "Salvando..."
                  : editingFk
                    ? "Atualizar Relação"
                    : "+ Criar Relação"}
              </button>
              {editingFk ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={function () {
                    setEditingFk(null);
                    setFkName("");
                  }}
                >
                  Cancelar Edição
                </button>
              ) : null}
            </div>
          </form>

          {foreignKeys.length === 0 ? (
            <div className="ws-service-empty">
              Nenhuma relação (Foreign Key) configurada em <code>{props.table}</code>.
            </div>
          ) : (
            <div className="table-scroll">
              <table className="stats-table">
                <thead>
                  <tr>
                    <th>Constraint</th>
                    <th>Coluna Local</th>
                    <th>Referência</th>
                    <th>ON DELETE</th>
                    <th>ON UPDATE</th>
                    <th className="ws-col-actions">Ações</th>
                  </tr>
                </thead>
                <tbody>
                  {foreignKeys.map(function (fk) {
                    var dropKey = "fk:" + fk.name;
                    return (
                      <tr key={fk.name}>
                        <td>
                          <code className="ws-code">{fk.name}</code>
                        </td>
                        <td>
                          <strong>{fk.column}</strong>
                        </td>
                        <td>
                          <code className="ws-code">
                            {fk.refTable}.{fk.refColumn}
                          </code>
                        </td>
                        <td>{fk.onDelete}</td>
                        <td>{fk.onUpdate}</td>
                        <td className="ws-col-actions">
                          {confirmDropKey === dropKey ? (
                            <div className="ws-actions-inline">
                              <button
                                type="button"
                                className="btn btn-danger btn-xs"
                                disabled={saving}
                                onClick={function () {
                                  mutateSchema(
                                    { op: "drop_fk", name: fk.name },
                                    'Relação "' + fk.name + '" removida.'
                                  );
                                }}
                              >
                                Confirmar
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-xs"
                                onClick={function () {
                                  setConfirmDropKey(null);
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
                                  setEditingFk(fk);
                                  setFkName(fk.name);
                                  setFkCol(fk.column);
                                  setFkRefTable(fk.refTable);
                                  setFkRefCol(fk.refColumn);
                                  setFkOnDelete(fk.onDelete);
                                  setFkOnUpdate(fk.onUpdate);
                                }}
                              >
                                Editar
                              </button>
                              <button
                                type="button"
                                className="btn btn-danger-outline btn-xs"
                                onClick={function () {
                                  setConfirmDropKey(dropKey);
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
          SUB-ABA: UNIQUE KEYS
         ======================== */}
      {subTab === "uniques" ? (
        <div>
          <form className="dbm-inline-editor" onSubmit={handleSaveUnique}>
            <h4 className="dbm-editor-title">
              {editingUq ? "Editar Unique Key: " + editingUq.name : "Criar Nova Unique Key"}
            </h4>
            <div className="form-group">
              <label className="form-label">Nome da Constraint (opcional)</label>
              <input
                type="text"
                className="form-input"
                placeholder="Ex.: uq_usuarios_email"
                value={uqName}
                onChange={function (e) {
                  setUqName(e.target.value);
                }}
                disabled={saving}
              />
            </div>
            <div className="form-group">
              <label className="form-label">Selecione as colunas que compõem a Unique Key</label>
              <div className="dbm-col-picker">
                {columns.map(function (c) {
                  var checked = uqCols.indexOf(c.name) !== -1;
                  return (
                    <label
                      key={c.name}
                      className={"dbm-col-chip" + (checked ? " dbm-col-chip-on" : "")}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={function () {
                          toggleColumnInList(uqCols, c.name, setUqCols);
                        }}
                      />{" "}
                      {c.name}
                    </label>
                  );
                })}
              </div>
            </div>
            <div className="ws-form-actions">
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={saving || uqCols.length === 0}
              >
                {saving
                  ? "Salvando..."
                  : editingUq
                    ? "Atualizar Unique Key"
                    : "+ Criar Unique Key"}
              </button>
              {editingUq ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={function () {
                    setEditingUq(null);
                    setUqName("");
                    setUqCols([]);
                  }}
                >
                  Cancelar Edição
                </button>
              ) : null}
            </div>
          </form>

          {uniqueKeys.length === 0 ? (
            <div className="ws-service-empty">
              Nenhuma Unique Key configurada em <code>{props.table}</code>.
            </div>
          ) : (
            <div className="table-scroll">
              <table className="stats-table">
                <thead>
                  <tr>
                    <th>Nome</th>
                    <th>Colunas</th>
                    <th className="ws-col-actions">Ações</th>
                  </tr>
                </thead>
                <tbody>
                  {uniqueKeys.map(function (uq) {
                    var dropKey = "uq:" + uq.name;
                    return (
                      <tr key={uq.name}>
                        <td>
                          <code className="ws-code">{uq.name}</code>
                        </td>
                        <td>
                          <code className="ws-code">{uq.columns.join(", ")}</code>
                        </td>
                        <td className="ws-col-actions">
                          {confirmDropKey === dropKey ? (
                            <div className="ws-actions-inline">
                              <button
                                type="button"
                                className="btn btn-danger btn-xs"
                                disabled={saving}
                                onClick={function () {
                                  mutateSchema(
                                    { op: "drop_unique", name: uq.name },
                                    'Unique Key "' + uq.name + '" removida.'
                                  );
                                }}
                              >
                                Confirmar
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-xs"
                                onClick={function () {
                                  setConfirmDropKey(null);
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
                                  setEditingUq(uq);
                                  setUqName(uq.name);
                                  setUqCols(uq.columns.slice());
                                }}
                              >
                                Editar
                              </button>
                              <button
                                type="button"
                                className="btn btn-danger-outline btn-xs"
                                onClick={function () {
                                  setConfirmDropKey(dropKey);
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
          SUB-ABA: ÍNDICES
         ======================== */}
      {subTab === "indexes" ? (
        <div>
          <form className="dbm-inline-editor" onSubmit={handleSaveIndex}>
            <h4 className="dbm-editor-title">
              {editingIdx ? "Editar Índice: " + editingIdx.name : "Criar Novo Índice"}
            </h4>
            <div className="row clearfix">
              <div className="col-3">
                <div className="form-group">
                  <label className="form-label">Nome do Índice (opcional)</label>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="Ex.: idx_usuarios_status"
                    value={idxName}
                    onChange={function (e) {
                      setIdxName(e.target.value);
                    }}
                    disabled={saving}
                  />
                </div>
              </div>
              {!isMongo ? (
                <div className="col-3">
                  <div className="form-group">
                    <label className="form-label">Método</label>
                    <select
                      className="form-input"
                      value={idxMethod}
                      onChange={function (e) {
                        setIdxMethod(e.target.value);
                      }}
                      disabled={saving}
                    >
                      {isPg ? (
                        <>
                          <option value="btree">btree (padrão)</option>
                          <option value="hash">hash</option>
                          <option value="gin">gin (JSONB / Arrays)</option>
                          <option value="gist">gist</option>
                          <option value="brin">brin</option>
                        </>
                      ) : (
                        <>
                          <option value="BTREE">BTREE (padrão)</option>
                          <option value="HASH">HASH</option>
                        </>
                      )}
                    </select>
                  </div>
                </div>
              ) : null}
              <div className="col-3">
                <div className="form-group">
                  <label className="form-label">Opções</label>
                  <div className="dbm-check-group">
                    <label className="dbm-check-inline">
                      <input
                        type="checkbox"
                        checked={idxUnique}
                        onChange={function (e) {
                          setIdxUnique(e.target.checked);
                        }}
                      />{" "}
                      UNIQUE INDEX
                    </label>
                  </div>
                </div>
              </div>
            </div>

            <div className="form-group">
              <label className="form-label">Colunas do Índice</label>
              <div className="dbm-col-picker">
                {columns.map(function (c) {
                  var checked = idxCols.indexOf(c.name) !== -1;
                  return (
                    <label
                      key={c.name}
                      className={"dbm-col-chip" + (checked ? " dbm-col-chip-on" : "")}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={function () {
                          toggleColumnInList(idxCols, c.name, setIdxCols);
                        }}
                      />{" "}
                      {c.name}
                    </label>
                  );
                })}
              </div>
            </div>

            <div className="ws-form-actions">
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={saving || idxCols.length === 0}
              >
                {saving
                  ? "Salvando..."
                  : editingIdx
                    ? "Atualizar Índice"
                    : "+ Criar Índice"}
              </button>
              {editingIdx ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={function () {
                    setEditingIdx(null);
                    setIdxName("");
                    setIdxCols([]);
                    setIdxUnique(false);
                  }}
                >
                  Cancelar Edição
                </button>
              ) : null}
            </div>
          </form>

          {indexes.length === 0 ? (
            <div className="ws-service-empty">
              Nenhum índice encontrado em <code>{props.table}</code>.
            </div>
          ) : (
            <div className="table-scroll">
              <table className="stats-table">
                <thead>
                  <tr>
                    <th>Nome</th>
                    <th>Colunas</th>
                    <th>Tipo / Método</th>
                    <th className="ws-col-actions">Ações</th>
                  </tr>
                </thead>
                <tbody>
                  {indexes.map(function (idx) {
                    var dropKey = "idx:" + idx.name;
                    return (
                      <tr key={idx.name}>
                        <td>
                          <code className="ws-code">{idx.name}</code>
                          {idx.isPrimary ? <span className="dbm-pk-pill">PK</span> : null}
                          {!idx.isPrimary && idx.unique ? (
                            <span className="dbm-uq-pill">UNIQUE</span>
                          ) : null}
                        </td>
                        <td>
                          <code className="ws-code">{idx.columns.join(", ") || "-"}</code>
                        </td>
                        <td>
                          <span className="cron-type-badge net-proto-badge">
                            {idx.method.toUpperCase()}
                          </span>
                        </td>
                        <td className="ws-col-actions">
                          {idx.isPrimary ? (
                            <span className="status-note">Chave Primária</span>
                          ) : confirmDropKey === dropKey ? (
                            <div className="ws-actions-inline">
                              <button
                                type="button"
                                className="btn btn-danger btn-xs"
                                disabled={saving}
                                onClick={function () {
                                  mutateSchema(
                                    { op: "drop_index", name: idx.name },
                                    'Índice "' + idx.name + '" removido.'
                                  );
                                }}
                              >
                                Confirmar
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-xs"
                                onClick={function () {
                                  setConfirmDropKey(null);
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
                                  setEditingIdx(idx);
                                  setIdxName(idx.name);
                                  setIdxCols(idx.columns.slice());
                                  setIdxUnique(idx.unique);
                                  setIdxMethod(idx.method);
                                }}
                              >
                                Editar
                              </button>
                              <button
                                type="button"
                                className="btn btn-danger-outline btn-xs"
                                onClick={function () {
                                  setConfirmDropKey(dropKey);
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
    </div>
  );
}
