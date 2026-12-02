import React, { useState } from "react";
import { api, isAbortError } from "../../../lib/api";
import type { ApiEnvelope, WorkspaceDatabaseEngine } from "../types";
import type { DatabaseCustomType } from "./types";

interface DatabaseTypesTabProps {
  apiBase: string;
  engine: WorkspaceDatabaseEngine;
  database: string;
  customTypes: DatabaseCustomType[];
  loading: boolean;
  onRefresh: () => void;
  onTypesChanged: (next: DatabaseCustomType[]) => void;
  onError: (msg: string | null) => void;
  onInfo: (msg: string | null) => void;
}

export function DatabaseTypesTab(props: DatabaseTypesTabProps) {
  const [kind, setKind] = useState<"enum" | "domain" | "composite">("enum");
  const [typeName, setTypeName] = useState("");
  const [enumValuesText, setEnumValuesText] = useState("ativo, inativo, pendente");
  const [baseType, setBaseType] = useState("VARCHAR(255)");
  const [checkConstraint, setCheckConstraint] = useState("");
  const [compositeFields, setCompositeFields] = useState<Array<{ name: string; type: string }>>([
    { name: "rua", type: "TEXT" },
    { name: "numero", type: "INTEGER" },
  ]);

  const [editingType, setEditingType] = useState<DatabaseCustomType | null>(null);
  const [editNewName, setEditNewName] = useState("");
  const [editAddValues, setEditAddValues] = useState("");
  const [renameValFrom, setRenameValFrom] = useState("");
  const [renameValTo, setRenameValTo] = useState("");
  const [mysqlReplaceValues, setMysqlReplaceValues] = useState("");

  const [confirmDeleteName, setConfirmDeleteName] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  var isPg = props.engine === "postgres";
  var isMysqlLike = props.engine === "mysql" || props.engine === "mariadb";

  function handleCreateType(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    var cleanName = typeName.trim();
    if (!cleanName) return;

    props.onError(null);
    props.onInfo(null);
    setSaving(true);

    var body: Record<string, unknown> = {
      db: props.database,
      name: cleanName,
      kind: kind,
    };

    if (kind === "enum") {
      var values = enumValuesText
        .split(/[\n,]/)
        .map(function (v) {
          return v.trim();
        })
        .filter(Boolean);
      if (values.length === 0) {
        props.onError("Informe ao menos um valor para o ENUM.");
        setSaving(false);
        return;
      }
      body.values = values;
    } else if (kind === "domain") {
      body.baseType = baseType.trim() || "TEXT";
      if (checkConstraint.trim()) {
        body.checkConstraint = checkConstraint.trim();
      }
    } else if (kind === "composite") {
      var validFields = compositeFields.filter(function (f) {
        return f.name.trim() && f.type.trim();
      });
      if (validFields.length === 0) {
        props.onError("Informe ao menos um campo para o tipo composto.");
        setSaving(false);
        return;
      }
      body.fields = validFields;
    }

    api
      .post<ApiEnvelope<DatabaseCustomType[]>>(props.apiBase + "/types", body)
      .then(function (res) {
        if (res && Array.isArray(res.data)) {
          props.onTypesChanged(res.data);
        }
        setTypeName("");
        props.onInfo('Tipo "' + cleanName + '" criado com sucesso.');
        setSaving(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        props.onError(err && err.message ? err.message : "Erro ao criar tipo.");
        setSaving(false);
      });
  }

  function startEditType(t: DatabaseCustomType) {
    setEditingType(t);
    setEditNewName(t.name);
    setEditAddValues("");
    setRenameValFrom(t.values.length > 0 ? t.values[0] : "");
    setRenameValTo("");
    setMysqlReplaceValues(t.values.join(", "));
    props.onError(null);
    props.onInfo(null);
  }

  function handleSaveEditType(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingType) return;

    props.onError(null);
    props.onInfo(null);
    setSaving(true);

    var payload: Record<string, unknown> = {
      db: props.database,
      name: editingType.name,
    };

    if (isPg) {
      if (editNewName.trim() && editNewName.trim() !== editingType.name) {
        payload.newName = editNewName.trim();
      }
      var newVals = editAddValues
        .split(/[\n,]/)
        .map(function (v) {
          return v.trim();
        })
        .filter(Boolean);
      if (newVals.length > 0) {
        payload.addValues = newVals;
      }
      if (renameValFrom.trim() && renameValTo.trim() && renameValFrom !== renameValTo) {
        payload.renameValue = { from: renameValFrom.trim(), to: renameValTo.trim() };
      }
    } else if (isMysqlLike) {
      var replaced = mysqlReplaceValues
        .split(/[\n,]/)
        .map(function (v) {
          return v.trim();
        })
        .filter(Boolean);
      payload.table = editingType.table;
      payload.column = editingType.column;
      payload.replaceValues = replaced;
    }

    api
      .put<ApiEnvelope<DatabaseCustomType[]>>(props.apiBase + "/types", payload)
      .then(function (res) {
        if (res && Array.isArray(res.data)) {
          props.onTypesChanged(res.data);
        }
        setEditingType(null);
        props.onInfo("Tipo atualizado com sucesso.");
        setSaving(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        props.onError(err && err.message ? err.message : "Erro ao editar tipo.");
        setSaving(false);
      });
  }

  function handleDeleteType(name: string, cascade: boolean) {
    setSaving(true);
    props.onError(null);
    props.onInfo(null);
    api
      .delete<ApiEnvelope<DatabaseCustomType[]>>(props.apiBase + "/types", {
        db: props.database,
        name: name,
        cascade: cascade,
      })
      .then(function (res) {
        if (res && Array.isArray(res.data)) {
          props.onTypesChanged(res.data);
        }
        setConfirmDeleteName(null);
        props.onInfo('Tipo "' + name + '" removido.');
        setSaving(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        props.onError(err && err.message ? err.message : "Erro ao remover tipo.");
        setSaving(false);
      });
  }

  if (!isPg && !isMysqlLike) {
    return (
      <div className="ws-service-empty">
        Tipos personalizados e ENUMs estão disponíveis para PostgreSQL, MySQL e MariaDB.
      </div>
    );
  }

  return (
    <div>
      <div className="module-header clearfix">
        <div className="dbm-head-left">
          <h3 className="module-title">
            Tipos &amp; Enums em <code>{props.database}</code>
          </h3>
        </div>
        <div className="dbm-toolbar-right">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={props.loading}
            onClick={props.onRefresh}
          >
            {props.loading ? "Atualizando..." : "Atualizar"}
          </button>
        </div>
      </div>

      {/* Formulário de criação (PostgreSQL) */}
      {isPg ? (
        <form className="dbm-inline-editor" onSubmit={handleCreateType}>
          <h4 className="dbm-editor-title">Criar Novo Tipo (ENUM, Domain ou Composto)</h4>
          <div className="row clearfix">
            <div className="col-2">
              <div className="form-group">
                <label className="form-label">Nome do Tipo</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder="Ex.: user_role, status_pedido"
                  value={typeName}
                  onChange={function (e) {
                    setTypeName(e.target.value);
                  }}
                  disabled={saving}
                />
              </div>
            </div>
            <div className="col-2">
              <div className="form-group">
                <label className="form-label">Categoria</label>
                <select
                  className="form-input"
                  value={kind}
                  onChange={function (e) {
                    setKind(e.target.value as "enum" | "domain" | "composite");
                  }}
                  disabled={saving}
                >
                  <option value="enum">ENUM (Lista de valores fixos)</option>
                  <option value="domain">DOMAIN (Tipo base + validação CHECK)</option>
                  <option value="composite">COMPOSITE (Estrutura de campos)</option>
                </select>
              </div>
            </div>
          </div>

          {kind === "enum" ? (
            <div className="form-group">
              <label className="form-label">
                Valores do ENUM (separados por vírgula ou quebra de linha)
              </label>
              <input
                type="text"
                className="form-input"
                placeholder="admin, editor, viewer"
                value={enumValuesText}
                onChange={function (e) {
                  setEnumValuesText(e.target.value);
                }}
                disabled={saving}
              />
            </div>
          ) : kind === "domain" ? (
            <div className="row clearfix">
              <div className="col-2">
                <div className="form-group">
                  <label className="form-label">Tipo Base</label>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="VARCHAR(255)"
                    value={baseType}
                    onChange={function (e) {
                      setBaseType(e.target.value);
                    }}
                    disabled={saving}
                  />
                </div>
              </div>
              <div className="col-2">
                <div className="form-group">
                  <label className="form-label">Restrição CHECK (opcional)</label>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="VALUE ~* '^[^@]+@[^@]+$'"
                    value={checkConstraint}
                    onChange={function (e) {
                      setCheckConstraint(e.target.value);
                    }}
                    disabled={saving}
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="form-group">
              <label className="form-label">Campos do Tipo Composto</label>
              {compositeFields.map(function (cf, idx) {
                return (
                  <div className="row clearfix dbm-compact-row" key={String(idx)}>
                    <div className="col-2">
                      <input
                        type="text"
                        className="form-input"
                        placeholder="Nome do campo"
                        value={cf.name}
                        onChange={function (e) {
                          var val = e.target.value;
                          setCompositeFields(function (prev) {
                            return prev.map(function (item, i) {
                              return i === idx ? { ...item, name: val } : item;
                            });
                          });
                        }}
                      />
                    </div>
                    <div className="col-2">
                      <input
                        type="text"
                        className="form-input"
                        placeholder="Tipo SQL (ex.: TEXT, INTEGER)"
                        value={cf.type}
                        onChange={function (e) {
                          var val = e.target.value;
                          setCompositeFields(function (prev) {
                            return prev.map(function (item, i) {
                              return i === idx ? { ...item, type: val } : item;
                            });
                          });
                        }}
                      />
                    </div>
                  </div>
                );
              })}
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={function () {
                  setCompositeFields(function (prev) {
                    return prev.concat([{ name: "", type: "TEXT" }]);
                  });
                }}
              >
                + Campo
              </button>
            </div>
          )}

          <div className="ws-form-actions">
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={saving || !typeName.trim()}
            >
              {saving ? "Criando..." : "+ Criar Tipo"}
            </button>
          </div>
        </form>
      ) : (
        <p className="module-desc app-module-note">
          No MySQL/MariaDB, colunas ENUM são definidas diretamente nas tabelas (ex.:{" "}
          <code>ENUM('ativo','inativo')</code>). Abaixo você pode visualizar e editar os
          valores permitidos das colunas ENUM existentes.
        </p>
      )}

      {/* Formulário de edição de Tipo */}
      {editingType ? (
        <form className="dbm-inline-editor" onSubmit={handleSaveEditType}>
          <h4 className="dbm-editor-title">
            Editar Tipo: <code>{editingType.name}</code>
          </h4>

          {isPg ? (
            <div>
              <div className="row clearfix">
                <div className="col-2">
                  <div className="form-group">
                    <label className="form-label">Renomear Tipo</label>
                    <input
                      type="text"
                      className="form-input"
                      value={editNewName}
                      onChange={function (e) {
                        setEditNewName(e.target.value);
                      }}
                      disabled={saving}
                    />
                  </div>
                </div>
                {editingType.kind === "enum" ? (
                  <div className="col-2">
                    <div className="form-group">
                      <label className="form-label">
                        Adicionar novos valores ao ENUM (vírgula)
                      </label>
                      <input
                        type="text"
                        className="form-input"
                        placeholder="Ex.: moderador, arquivado"
                        value={editAddValues}
                        onChange={function (e) {
                          setEditAddValues(e.target.value);
                        }}
                        disabled={saving}
                      />
                    </div>
                  </div>
                ) : null}
              </div>

              {editingType.kind === "enum" && editingType.values.length > 0 ? (
                <div className="row clearfix">
                  <div className="col-2">
                    <div className="form-group">
                      <label className="form-label">Renomear valor existente (opcional)</label>
                      <select
                        className="form-input"
                        value={renameValFrom}
                        onChange={function (e) {
                          setRenameValFrom(e.target.value);
                        }}
                      >
                        {editingType.values.map(function (v) {
                          return (
                            <option key={v} value={v}>
                              {v}
                            </option>
                          );
                        })}
                      </select>
                    </div>
                  </div>
                  <div className="col-2">
                    <div className="form-group">
                      <label className="form-label">Para novo nome</label>
                      <input
                        type="text"
                        className="form-input"
                        placeholder="Deixe vazio para não renomear"
                        value={renameValTo}
                        onChange={function (e) {
                          setRenameValTo(e.target.value);
                        }}
                        disabled={saving}
                      />
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="form-group">
              <label className="form-label">Valores permitidos do ENUM (vírgula)</label>
              <input
                type="text"
                className="form-input"
                value={mysqlReplaceValues}
                onChange={function (e) {
                  setMysqlReplaceValues(e.target.value);
                }}
                disabled={saving}
              />
            </div>
          )}

          <div className="ws-form-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
              {saving ? "Salvando..." : "Salvar Alterações"}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={function () {
                setEditingType(null);
              }}
            >
              Cancelar
            </button>
          </div>
        </form>
      ) : null}

      {/* Lista de Tipos */}
      {props.customTypes.length === 0 ? (
        <div className="ws-service-empty">
          Nenhum tipo personalizado ou ENUM encontrado em <code>{props.database}</code>.
        </div>
      ) : (
        <div className="table-scroll">
          <table className="stats-table">
            <thead>
              <tr>
                <th>Nome</th>
                <th>Categoria</th>
                <th>Valores / Definição</th>
                <th className="ws-col-actions">Ações</th>
              </tr>
            </thead>
            <tbody>
              {props.customTypes.map(function (t) {
                var confirming = confirmDeleteName === t.name;
                return (
                  <tr key={t.name}>
                    <td>
                      <code className="ws-code">{t.name}</code>
                    </td>
                    <td>
                      <span className="cron-type-badge net-proto-badge">
                        {t.kind.toUpperCase()}
                      </span>
                    </td>
                    <td>
                      {t.kind === "enum" ? (
                        <div>
                          {t.values.map(function (v) {
                            return (
                              <span key={v} className="dbm-enum-val dbm-enum-chip">
                                {v}
                              </span>
                            );
                          })}
                        </div>
                      ) : (
                        <code className="ws-code">{t.definition || "-"}</code>
                      )}
                    </td>
                    <td className="ws-col-actions">
                      {confirming ? (
                        <div className="ws-actions-inline">
                          <button
                            type="button"
                            className="btn btn-danger btn-xs"
                            disabled={saving}
                            onClick={function () {
                              handleDeleteType(t.name, false);
                            }}
                          >
                            Excluir
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger-outline btn-xs"
                            disabled={saving}
                            onClick={function () {
                              handleDeleteType(t.name, true);
                            }}
                          >
                            Cascade
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            onClick={function () {
                              setConfirmDeleteName(null);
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
                              startEditType(t);
                            }}
                          >
                            Editar
                          </button>
                          {isPg ? (
                            <button
                              type="button"
                              className="btn btn-danger-outline btn-xs"
                              onClick={function () {
                                setConfirmDeleteName(t.name);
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
      )}
    </div>
  );
}
