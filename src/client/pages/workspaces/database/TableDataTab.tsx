import React, { useEffect, useState } from "react";
import { api, isAbortError } from "../../../lib/api";
import type { ApiEnvelope, WorkspaceDatabaseEngine } from "../types";
import {
  formatCellValue,
  type QueryExecutionResult,
  type TableBrowseFilter,
  type TableBrowseResult,
  type TableColumnMeta,
  type TableFilterOperator,
} from "./types";

interface TableDataTabProps {
  apiBase: string;
  engine: WorkspaceDatabaseEngine;
  database: string;
  table: string;
  onError: (msg: string | null) => void;
  onInfo: (msg: string | null) => void;
  onTableDeleted?: () => void;
}

interface FieldDraft {
  key: string;
  value: string;
  isNull: boolean;
  kind: TableColumnMeta["inputKind"];
  rawType: string;
  enumValues?: string[];
  nullable: boolean;
  isPrimaryKey: boolean;
  isAutoIncrement: boolean;
  readOnly: boolean;
}

var FILTER_OPERATORS: Array<{ value: TableFilterOperator; label: string }> = [
  { value: "eq", label: "= (Igual)" },
  { value: "neq", label: "!= (Diferente)" },
  { value: "gt", label: "> (Maior que)" },
  { value: "gte", label: ">= (Maior ou igual)" },
  { value: "lt", label: "< (Menor que)" },
  { value: "lte", label: "<= (Menor ou igual)" },
  { value: "contains", label: "Contém (ILIKE)" },
  { value: "not_contains", label: "Não contém" },
  { value: "starts_with", label: "Começa com" },
  { value: "ends_with", label: "Termina com" },
  { value: "in", label: "IN (lista)" },
  { value: "not_in", label: "NOT IN (fora da lista)" },
  { value: "between", label: "BETWEEN (faixa De - Até)" },
  { value: "is_null", label: "IS NULL" },
  { value: "is_not_null", label: "IS NOT NULL" },
];

function toDatetimeLocalValue(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  var str = String(raw).trim();
  var match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)/.exec(str);
  if (match) {
    return match[1] + "T" + match[2].slice(0, 5);
  }
  return str;
}

function toDateValue(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  var str = String(raw).trim();
  var match = /^(\d{4}-\d{2}-\d{2})/.exec(str);
  return match ? match[1] : str;
}

function toTimeValue(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  var str = String(raw).trim();
  var match = /^(\d{2}:\d{2}(?::\d{2})?)/.exec(str);
  return match ? match[1] : str;
}

function detectValueKindFallback(val: unknown): TableColumnMeta["inputKind"] {
  if (val === null || val === undefined) return "string";
  if (typeof val === "boolean") return "boolean";
  if (typeof val === "number") return "number";
  if (typeof val === "object") return "json";
  return "string";
}

function formatInitialInputValue(
  val: unknown,
  kind: TableColumnMeta["inputKind"]
): string {
  if (val === null || val === undefined) return "";
  if (kind === "json") {
    try {
      return typeof val === "string" ? val : JSON.stringify(val, null, 2);
    } catch {
      return String(val);
    }
  }
  if (kind === "boolean") {
    return val === true || String(val).toLowerCase() === "true" || String(val) === "1"
      ? "true"
      : "false";
  }
  if (kind === "datetime") return toDatetimeLocalValue(val);
  if (kind === "date") return toDateValue(val);
  if (kind === "time") return toTimeValue(val);
  return String(val);
}

function parseDraftToPayloadValue(field: FieldDraft): unknown {
  if (field.isNull) return null;
  var raw = field.value;

  if (field.kind === "boolean") {
    var lower = raw.trim().toLowerCase();
    return lower === "true" || lower === "1" || lower === "t";
  }
  if (field.kind === "number") {
    var trimmed = raw.trim();
    if (trimmed === "") return null;
    var num = Number(trimmed);
    if (!Number.isFinite(num)) {
      throw new Error('Valor numérico inválido no campo "' + field.key + '": ' + raw);
    }
    return num;
  }
  if (field.kind === "json") {
    if (raw.trim() === "") return null;
    try {
      return JSON.parse(raw);
    } catch (e: any) {
      throw new Error(
        'JSON inválido no campo "' + field.key + '": ' + (e && e.message ? e.message : "")
      );
    }
  }
  if (field.kind === "datetime" && raw.indexOf("T") !== -1) {
    return raw.replace("T", " ");
  }
  return raw;
}

function buildMetaMap(data: TableBrowseResult | null): Record<string, TableColumnMeta> {
  var map: Record<string, TableColumnMeta> = {};
  if (!data || !Array.isArray(data.columnMeta)) return map;
  for (var i = 0; i < data.columnMeta.length; i++) {
    map[data.columnMeta[i].name] = data.columnMeta[i];
  }
  return map;
}

export function TableDataTab(props: TableDataTabProps) {
  const [tableData, setTableData] = useState<TableBrowseResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [limit, setLimit] = useState(50);

  // Filtros de SELECT (campos específicos + condições de valores + ordenação)
  const [showFilters, setShowFilters] = useState(false);
  const [showColumnPicker, setShowColumnPicker] = useState(false);
  const [selectedColumns, setSelectedColumns] = useState<string[]>([]);
  const [filters, setFilters] = useState<TableBrowseFilter[]>([]);
  const [orderBy, setOrderBy] = useState<string>("");
  const [orderDir, setOrderDir] = useState<"asc" | "desc">("asc");

  // Inserção
  const [showInsert, setShowInsert] = useState(false);
  const [insertDrafts, setInsertDrafts] = useState<FieldDraft[]>([]);
  const [mongoInsertText, setMongoInsertText] = useState('{\n  "nome": ""\n}');

  // Edição
  const [editingRowIdx, setEditingRowIdx] = useState<number | null>(null);
  const [editDrafts, setEditDrafts] = useState<FieldDraft[]>([]);
  const [newMongoKey, setNewMongoKey] = useState("");
  const [newMongoVal, setNewMongoVal] = useState("");
  const [newMongoKind, setNewMongoKind] = useState<TableColumnMeta["inputKind"]>("string");

  const [confirmDeleteIdx, setConfirmDeleteIdx] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);

  var isMongo = props.engine === "mongodb";
  var isRedis = props.engine === "redis";

  function buildInsertDraftsFromData(data: TableBrowseResult): FieldDraft[] {
    var metaMap = buildMetaMap(data);
    var cols = data.allColumns && data.allColumns.length > 0 ? data.allColumns : data.columns || [];
    var list: FieldDraft[] = [];
    for (var i = 0; i < cols.length; i++) {
      var col = cols[i];
      if (isMongo && col === "_id") continue;
      if (isRedis && (col === "type" || col === "ttl")) continue;
      var meta = metaMap[col];
      var kind: TableColumnMeta["inputKind"] = meta ? meta.inputKind : "string";
      var enumValues = meta ? meta.enumValues : undefined;
      var defaultVal = "";
      if (kind === "enum" && enumValues && enumValues.length > 0 && !(meta && meta.nullable)) {
        defaultVal = enumValues[0];
      } else if (kind === "boolean" && !(meta && meta.nullable)) {
        defaultVal = "false";
      } else if (isRedis && col === "key") {
        defaultVal = props.table;
      }

      list.push({
        key: col,
        value: defaultVal,
        isNull: false,
        kind: kind,
        rawType: meta ? meta.rawType : "text",
        enumValues: enumValues,
        nullable: meta ? meta.nullable : true,
        isPrimaryKey: meta ? meta.isPrimaryKey : col === data.primaryKey,
        isAutoIncrement: meta ? meta.isAutoIncrement : false,
        readOnly: false,
      });
    }
    return list;
  }

  function loadRows(opts?: {
    limit?: number;
    columns?: string[];
    filters?: TableBrowseFilter[];
    orderBy?: string;
    orderDir?: "asc" | "desc";
  }) {
    if (!props.apiBase || !props.database || !props.table) return;
    setLoading(true);
    setEditingRowIdx(null);
    setConfirmDeleteIdx(null);

    var useLimit = opts && opts.limit !== undefined ? opts.limit : limit;
    var useCols = opts && opts.columns !== undefined ? opts.columns : selectedColumns;
    var useFilters = opts && opts.filters !== undefined ? opts.filters : filters;
    var useOrderBy = opts && opts.orderBy !== undefined ? opts.orderBy : orderBy;
    var useOrderDir = opts && opts.orderDir !== undefined ? opts.orderDir : orderDir;

    var cleanFilters = useFilters
      .filter(function (f) {
        if (!f.column) return false;
        if (f.operator === "is_null" || f.operator === "is_not_null") return true;
        if (f.operator === "between") return Boolean(f.value.trim());
        return f.value.trim() !== "";
      })
      .map(function (f) {
        return {
          column: f.column,
          operator: f.operator,
          value: f.value,
          valueTo: f.valueTo || undefined,
        };
      });

    api
      .post<ApiEnvelope<TableBrowseResult>>(props.apiBase + "/rows", {
        db: props.database,
        table: props.table,
        limit: useLimit,
        columns: useCols.length > 0 ? useCols : undefined,
        filters: cleanFilters.length > 0 ? cleanFilters : undefined,
        orderBy: useOrderBy || undefined,
        orderDir: useOrderBy ? useOrderDir : undefined,
      })
      .then(function (res) {
        if (res && res.data) {
          setTableData(res.data);
          setInsertDrafts(buildInsertDraftsFromData(res.data));
          if (isMongo) {
            var tpl: Record<string, string> = {};
            var allC = res.data.allColumns || res.data.columns;
            for (var i = 0; i < allC.length; i++) {
              if (allC[i] !== "_id") tpl[allC[i]] = "";
            }
            if (Object.keys(tpl).length === 0) tpl.nome = "";
            setMongoInsertText(JSON.stringify(tpl, null, 2));
          }
        }
        setLoading(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        props.onError(err && err.message ? err.message : "Erro ao consultar registros.");
        setLoading(false);
      });
  }

  useEffect(
    function () {
      setShowInsert(false);
      setEditingRowIdx(null);
      setConfirmDeleteIdx(null);
      setSelectedColumns([]);
      setFilters([]);
      setOrderBy("");
      setOrderDir("asc");
      loadRows({ limit: limit, columns: [], filters: [], orderBy: "", orderDir: "asc" });
    },
    [props.apiBase, props.database, props.table]
  );

  function addFilterRow() {
    var allCols =
      tableData && tableData.allColumns && tableData.allColumns.length > 0
        ? tableData.allColumns
        : tableData
          ? tableData.columns
          : [];
    var defaultCol = allCols.length > 0 ? allCols[0] : "";
    setFilters(function (prev) {
      return prev.concat([
        {
          id: String(Date.now()) + "_" + String(prev.length),
          column: defaultCol,
          operator: "eq",
          value: "",
          valueTo: "",
        },
      ]);
    });
    setShowFilters(true);
  }

  function updateFilterRow(idx: number, patch: Partial<TableBrowseFilter>) {
    setFilters(function (prev) {
      return prev.map(function (item, i) {
        return i === idx ? { ...item, ...patch } : item;
      });
    });
  }

  function removeFilterRow(idx: number) {
    var next = filters.filter(function (_, i) {
      return i !== idx;
    });
    setFilters(next);
    loadRows({ filters: next });
  }

  function clearAllFilters() {
    setFilters([]);
    setSelectedColumns([]);
    setOrderBy("");
    setOrderDir("asc");
    loadRows({ columns: [], filters: [], orderBy: "", orderDir: "asc" });
  }

  function toggleSelectedColumn(col: string) {
    var allCols =
      tableData && tableData.allColumns && tableData.allColumns.length > 0
        ? tableData.allColumns
        : tableData
          ? tableData.columns
          : [];
    var current = selectedColumns.length > 0 ? selectedColumns : allCols.slice();
    var next: string[];
    if (current.indexOf(col) !== -1) {
      next = current.filter(function (c) {
        return c !== col;
      });
    } else {
      next = current.concat([col]);
    }
    if (next.length === 0) return; // mantém ao menos 1 coluna
    if (next.length === allCols.length) {
      setSelectedColumns([]);
    } else {
      setSelectedColumns(next);
    }
  }

  function buildWhereForRow(row: Record<string, any>): Record<string, unknown> {
    if (tableData && tableData.primaryKey && row[tableData.primaryKey] !== undefined) {
      var obj: Record<string, unknown> = {};
      obj[tableData.primaryKey] = row[tableData.primaryKey];
      return obj;
    }
    var copy: Record<string, unknown> = {};
    var keys = Object.keys(row);
    for (var i = 0; i < keys.length; i++) {
      copy[keys[i]] = row[keys[i]];
    }
    return copy;
  }

  function startEdit(rowIdx: number, row: Record<string, any>) {
    props.onError(null);
    props.onInfo(null);
    setShowInsert(false);
    setConfirmDeleteIdx(null);
    setEditingRowIdx(rowIdx);

    var metaMap = buildMetaMap(tableData);
    var keys: string[] = [];
    var seen: Record<string, boolean> = {};
    var cols = tableData ? tableData.columns : [];
    for (var i = 0; i < cols.length; i++) {
      if (!seen[cols[i]]) {
        seen[cols[i]] = true;
        keys.push(cols[i]);
      }
    }
    var rowKeys = Object.keys(row);
    for (var j = 0; j < rowKeys.length; j++) {
      if (!seen[rowKeys[j]]) {
        seen[rowKeys[j]] = true;
        keys.push(rowKeys[j]);
      }
    }

    var drafts: FieldDraft[] = keys.map(function (k) {
      var val = row[k];
      var meta = metaMap[k];
      var kind: TableColumnMeta["inputKind"] = meta
        ? meta.inputKind
        : detectValueKindFallback(val);
      return {
        key: k,
        value: formatInitialInputValue(val, kind),
        isNull: val === null || val === undefined,
        kind: kind,
        rawType: meta ? meta.rawType : kind,
        enumValues: meta ? meta.enumValues : undefined,
        nullable: meta ? meta.nullable : true,
        isPrimaryKey: meta ? meta.isPrimaryKey : Boolean(tableData && k === tableData.primaryKey),
        isAutoIncrement: meta ? meta.isAutoIncrement : false,
        readOnly: isMongo && k === "_id",
      };
    });

    setEditDrafts(drafts);
    setNewMongoKey("");
    setNewMongoVal("");
    setNewMongoKind("string");
  }

  function updateDraft(
    setter: React.Dispatch<React.SetStateAction<FieldDraft[]>>,
    index: number,
    patch: Partial<FieldDraft>
  ) {
    setter(function (prev) {
      return prev.map(function (d, i) {
        return i === index ? { ...d, ...patch } : d;
      });
    });
  }

  function handleInsert(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    props.onError(null);
    props.onInfo(null);

    var payloadValues: Record<string, unknown> = {};

    if (isMongo) {
      try {
        var parsedDoc = JSON.parse(mongoInsertText);
        if (!parsedDoc || typeof parsedDoc !== "object" || Array.isArray(parsedDoc)) {
          throw new Error("O documento MongoDB precisa ser um objeto JSON { ... }.");
        }
        payloadValues = parsedDoc;
      } catch (e: any) {
        props.onError("JSON inválido: " + (e && e.message ? e.message : ""));
        return;
      }
    } else if (isRedis) {
      var kDraft = insertDrafts.find(function (d) {
        return d.key === "key";
      });
      var vDraft = insertDrafts.find(function (d) {
        return d.key === "value";
      });
      var rKey = (kDraft ? kDraft.value : props.table).trim();
      if (!rKey) {
        props.onError("Informe o nome da chave Redis.");
        return;
      }
      payloadValues = { key: rKey, value: vDraft ? vDraft.value : "" };
    } else {
      try {
        for (var i = 0; i < insertDrafts.length; i++) {
          var f = insertDrafts[i];
          if ((f.isAutoIncrement || f.isPrimaryKey) && !f.isNull && f.value.trim() === "") {
            continue;
          }
          if (f.isNull) {
            payloadValues[f.key] = null;
          } else if (f.value === "" && f.nullable && f.kind !== "string" && f.kind !== "text") {
            continue;
          } else {
            payloadValues[f.key] = parseDraftToPayloadValue(f);
          }
        }
      } catch (e: any) {
        props.onError(e && e.message ? e.message : "Valor inválido.");
        return;
      }
      if (Object.keys(payloadValues).length === 0) {
        props.onError("Preencha pelo menos um campo para inserir.");
        return;
      }
    }

    setSaving(true);
    api
      .post<ApiEnvelope<QueryExecutionResult>>(props.apiBase + "/query", {
        action: "insert",
        database: props.database,
        table: props.table,
        values: payloadValues,
      })
      .then(function () {
        setShowInsert(false);
        props.onInfo("Registro inserido com sucesso.");
        loadRows();
        setSaving(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        props.onError(err && err.message ? err.message : "Erro ao inserir registro.");
        setSaving(false);
      });
  }

  function handleUpdate(event: React.FormEvent<HTMLFormElement>, originalRow: Record<string, any>) {
    event.preventDefault();
    props.onError(null);
    props.onInfo(null);

    var updatedValues: Record<string, unknown> = {};
    try {
      for (var i = 0; i < editDrafts.length; i++) {
        var f = editDrafts[i];
        if (f.readOnly) continue;
        if (isRedis && (f.key === "type" || f.key === "ttl")) continue;
        updatedValues[f.key] = parseDraftToPayloadValue(f);
      }
    } catch (e: any) {
      props.onError(e && e.message ? e.message : "Erro ao validar campos.");
      return;
    }

    setSaving(true);
    api
      .post<ApiEnvelope<QueryExecutionResult>>(props.apiBase + "/query", {
        action: "update",
        database: props.database,
        table: props.table,
        where: buildWhereForRow(originalRow),
        values: updatedValues,
      })
      .then(function () {
        setEditingRowIdx(null);
        props.onInfo("Registro atualizado com sucesso.");
        loadRows();
        setSaving(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        props.onError(err && err.message ? err.message : "Erro ao atualizar registro.");
        setSaving(false);
      });
  }

  function handleDelete(row: Record<string, any>) {
    setSaving(true);
    props.onError(null);
    props.onInfo(null);
    api
      .post<ApiEnvelope<QueryExecutionResult>>(props.apiBase + "/query", {
        action: "delete",
        database: props.database,
        table: props.table,
        where: buildWhereForRow(row),
      })
      .then(function () {
        setConfirmDeleteIdx(null);
        props.onInfo("Registro excluído.");
        if (isRedis && props.onTableDeleted) {
          props.onTableDeleted();
        } else {
          loadRows();
        }
        setSaving(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        props.onError(err && err.message ? err.message : "Erro ao excluir registro.");
        setSaving(false);
      });
  }

  function renderTypedInput(
    field: FieldDraft,
    idx: number,
    setter: React.Dispatch<React.SetStateAction<FieldDraft[]>>,
    isInsertMode: boolean
  ) {
    var disabled = saving || field.readOnly || field.isNull;

    if (field.kind === "enum" && Array.isArray(field.enumValues) && field.enumValues.length > 0) {
      return (
        <select
          className="form-input"
          value={field.isNull ? "" : field.value}
          disabled={disabled}
          onChange={function (e) {
            updateDraft(setter, idx, { value: e.target.value, isNull: false });
          }}
        >
          {field.nullable || field.value === "" ? (
            <option value="">-- Selecione um valor ENUM --</option>
          ) : null}
          {field.enumValues.map(function (opt) {
            return (
              <option key={opt} value={opt}>
                {opt}
              </option>
            );
          })}
        </select>
      );
    }

    if (field.kind === "boolean") {
      return (
        <select
          className="form-input"
          value={field.isNull ? "" : field.value === "true" ? "true" : "false"}
          disabled={disabled}
          onChange={function (e) {
            updateDraft(setter, idx, { value: e.target.value, isNull: false });
          }}
        >
          {field.nullable && field.value === "" ? (
            <option value="">-- Selecione --</option>
          ) : null}
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      );
    }

    if (field.kind === "json") {
      return (
        <textarea
          className="form-input form-textarea form-code-editor dbm-json-field"
          rows={3}
          placeholder={field.isNull ? "NULL" : '{ "chave": "valor" }'}
          value={field.isNull ? "" : field.value}
          disabled={disabled}
          spellCheck={false}
          onChange={function (e) {
            updateDraft(setter, idx, { value: e.target.value, isNull: false });
          }}
        />
      );
    }

    if (field.kind === "text") {
      return (
        <textarea
          className="form-input form-textarea"
          rows={2}
          placeholder={field.isNull ? "NULL" : ""}
          value={field.isNull ? "" : field.value}
          disabled={disabled}
          onChange={function (e) {
            updateDraft(setter, idx, { value: e.target.value, isNull: false });
          }}
        />
      );
    }

    var inputType = "text";
    if (field.kind === "number") inputType = "number";
    else if (field.kind === "date") inputType = "date";
    else if (field.kind === "datetime") inputType = "datetime-local";
    else if (field.kind === "time") inputType = "time";

    return (
      <input
        type={inputType}
        step={field.kind === "number" ? "any" : undefined}
        className="form-input"
        value={field.isNull ? "" : field.value}
        placeholder={
          field.isNull
            ? "NULL"
            : isInsertMode && (field.isAutoIncrement || field.isPrimaryKey)
              ? "Vazio = auto"
              : field.kind === "uuid"
                ? "00000000-0000-0000-0000-000000000000"
                : ""
        }
        disabled={disabled}
        onChange={function (e) {
          updateDraft(setter, idx, { value: e.target.value, isNull: false });
        }}
      />
    );
  }

  var metaMap = buildMetaMap(tableData);
  var allColumns =
    tableData && tableData.allColumns && tableData.allColumns.length > 0
      ? tableData.allColumns
      : tableData
        ? tableData.columns
        : [];
  var activeFilterCount = filters.filter(function (f) {
    if (!f.column) return false;
    if (f.operator === "is_null" || f.operator === "is_not_null") return true;
    return f.value.trim() !== "";
  }).length;
  var hasAnyQueryCustomization =
    activeFilterCount > 0 || selectedColumns.length > 0 || Boolean(orderBy);

  return (
    <div>
      <div className="module-header clearfix">
        <div className="dbm-head-left">
          <h2 className="module-title">
            Registros de <code>{props.table}</code>
          </h2>
        </div>
        <div className="dbm-toolbar-right ws-actions-inline">
          {!isRedis ? (
            <>
              <button
                type="button"
                className={
                  "btn btn-sm " +
                  (showColumnPicker || selectedColumns.length > 0
                    ? "btn-primary"
                    : "btn-secondary")
                }
                onClick={function () {
                  setShowColumnPicker(!showColumnPicker);
                }}
              >
                Campos ({selectedColumns.length > 0 ? selectedColumns.length : allColumns.length}/
                {allColumns.length})
              </button>
              <button
                type="button"
                className={
                  "btn btn-sm " +
                  (showFilters || activeFilterCount > 0 ? "btn-primary" : "btn-secondary")
                }
                onClick={function () {
                  if (!showFilters && filters.length === 0) {
                    addFilterRow();
                  } else {
                    setShowFilters(!showFilters);
                  }
                }}
              >
                Filtros{activeFilterCount > 0 ? " (" + activeFilterCount + ")" : ""}
              </button>
            </>
          ) : null}

          <select
            className="form-input dbm-limit-select"
            value={limit}
            onChange={function (e) {
              var nextLim = Number(e.target.value) || 50;
              setLimit(nextLim);
              loadRows({ limit: nextLim });
            }}
          >
            <option value={25}>25 linhas</option>
            <option value={50}>50 linhas</option>
            <option value={100}>100 linhas</option>
            <option value={200}>200 linhas</option>
          </select>

          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={function () {
              setEditingRowIdx(null);
              setShowInsert(!showInsert);
            }}
          >
            {showInsert ? "Fechar" : "+ Inserir"}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading}
            onClick={function () {
              loadRows();
            }}
          >
            {loading ? "Carregando..." : "Atualizar"}
          </button>
        </div>
      </div>

      {/* Painel de Seleção de Campos específicos (SELECT col1, col2...) */}
      {showColumnPicker && !isRedis && allColumns.length > 0 ? (
        <div className="dbm-inline-editor">
          <div className="dbm-field-header clearfix">
            <h4 className="dbm-editor-title dbm-field-label">
              Selecionar Campos do SELECT
            </h4>
            <div className="dbm-field-tools">
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={function () {
                  setSelectedColumns([]);
                  loadRows({ columns: [] });
                }}
              >
                Todos os Campos
              </button>
            </div>
          </div>
          <div className="dbm-col-picker">
            {allColumns.map(function (col) {
              var checked =
                selectedColumns.length === 0 || selectedColumns.indexOf(col) !== -1;
              return (
                <label
                  key={col}
                  className={"dbm-col-chip" + (checked ? " dbm-col-chip-on" : "")}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={function () {
                      toggleSelectedColumn(col);
                    }}
                  />{" "}
                  {col}
                </label>
              );
            })}
          </div>
          <div className="ws-form-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={loading}
              onClick={function () {
                loadRows();
              }}
            >
              Aplicar Campos
            </button>
          </div>
        </div>
      ) : null}

      {/* Painel de Filtros por Valores (=, !=, IN, NOT IN, BETWEEN, ILIKE, NULL, ORDER BY) */}
      {showFilters && !isRedis ? (
        <form
          className="dbm-inline-editor"
          onSubmit={function (e) {
            e.preventDefault();
            loadRows();
          }}
        >
          <div className="dbm-field-header clearfix">
            <h4 className="dbm-editor-title dbm-field-label">
              Filtrar &amp; Ordenar Registros (WHERE / ORDER BY)
            </h4>
            <div className="dbm-field-tools ws-actions-inline">
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={addFilterRow}
              >
                + Adicionar Filtro
              </button>
              {hasAnyQueryCustomization ? (
                <button
                  type="button"
                  className="btn btn-danger-outline btn-xs"
                  onClick={clearAllFilters}
                >
                  Limpar Tudo
                </button>
              ) : null}
            </div>
          </div>

          {filters.map(function (f, fIdx) {
            var colMeta = metaMap[f.column];
            var isNoValueOp = f.operator === "is_null" || f.operator === "is_not_null";
            var isBetween = f.operator === "between";
            var isListOp = f.operator === "in" || f.operator === "not_in";
            var useEnumDropdown =
              !isNoValueOp &&
              !isBetween &&
              !isListOp &&
              (f.operator === "eq" || f.operator === "neq") &&
              colMeta &&
              colMeta.inputKind === "enum" &&
              Array.isArray(colMeta.enumValues) &&
              colMeta.enumValues.length > 0;
            var useBoolDropdown =
              !isNoValueOp &&
              !isBetween &&
              !isListOp &&
              (f.operator === "eq" || f.operator === "neq") &&
              colMeta &&
              colMeta.inputKind === "boolean";

            return (
              <div className="row clearfix dbm-filter-row" key={f.id}>
                <div className="col-4">
                  <select
                    className="form-input dbm-tbl-input"
                    value={f.column}
                    onChange={function (e) {
                      updateFilterRow(fIdx, { column: e.target.value, value: "", valueTo: "" });
                    }}
                  >
                    {allColumns.map(function (c) {
                      return (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      );
                    })}
                  </select>
                </div>

                <div className="col-4">
                  <select
                    className="form-input dbm-tbl-input"
                    value={f.operator}
                    onChange={function (e) {
                      updateFilterRow(fIdx, {
                        operator: e.target.value as TableFilterOperator,
                      });
                    }}
                  >
                    {FILTER_OPERATORS.map(function (op) {
                      return (
                        <option key={op.value} value={op.value}>
                          {op.label}
                        </option>
                      );
                    })}
                  </select>
                </div>

                <div className="col-4">
                  {isNoValueOp ? (
                    <input
                      type="text"
                      className="form-input dbm-tbl-input"
                      value="(sem valor)"
                      disabled
                    />
                  ) : isBetween ? (
                    <div className="clearfix">
                      <input
                        type="text"
                        className="form-input dbm-tbl-input dbm-between-in"
                        placeholder="De"
                        value={f.value}
                        onChange={function (e) {
                          updateFilterRow(fIdx, { value: e.target.value });
                        }}
                      />
                      <span className="dbm-between-sep">-</span>
                      <input
                        type="text"
                        className="form-input dbm-tbl-input dbm-between-in"
                        placeholder="Até"
                        value={f.valueTo}
                        onChange={function (e) {
                          updateFilterRow(fIdx, { valueTo: e.target.value });
                        }}
                      />
                    </div>
                  ) : useEnumDropdown && colMeta && colMeta.enumValues ? (
                    <select
                      className="form-input dbm-tbl-input"
                      value={f.value}
                      onChange={function (e) {
                        updateFilterRow(fIdx, { value: e.target.value });
                      }}
                    >
                      <option value="">-- Valor ENUM --</option>
                      {colMeta.enumValues.map(function (v) {
                        return (
                          <option key={v} value={v}>
                            {v}
                          </option>
                        );
                      })}
                    </select>
                  ) : useBoolDropdown ? (
                    <select
                      className="form-input dbm-tbl-input"
                      value={f.value}
                      onChange={function (e) {
                        updateFilterRow(fIdx, { value: e.target.value });
                      }}
                    >
                      <option value="">-- Booleano --</option>
                      <option value="true">true</option>
                      <option value="false">false</option>
                    </select>
                  ) : (
                    <input
                      type="text"
                      className="form-input dbm-tbl-input"
                      placeholder={
                        isListOp
                          ? "Valores separados por vírgula (ex.: a, b, c)"
                          : "Valor do filtro..."
                      }
                      value={f.value}
                      onChange={function (e) {
                        updateFilterRow(fIdx, { value: e.target.value });
                      }}
                    />
                  )}
                </div>

                <div className="col-4">
                  <button
                    type="button"
                    className="btn btn-danger-outline btn-xs"
                    onClick={function () {
                      removeFilterRow(fIdx);
                    }}
                  >
                    Remover
                  </button>
                </div>
              </div>
            );
          })}

          {/* Ordenação */}
          <div className="row clearfix dbm-order-row">
            <div className="col-4">
              <label className="form-label">Ordenar por</label>
              <select
                className="form-input dbm-tbl-input"
                value={orderBy}
                onChange={function (e) {
                  setOrderBy(e.target.value);
                }}
              >
                <option value="">-- Ordem padrão --</option>
                {allColumns.map(function (c) {
                  return (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  );
                })}
              </select>
            </div>
            <div className="col-4">
              <label className="form-label">Direção</label>
              <select
                className="form-input dbm-tbl-input"
                value={orderDir}
                disabled={!orderBy}
                onChange={function (e) {
                  setOrderDir(e.target.value as "asc" | "desc");
                }}
              >
                <option value="asc">ASC (Crescente)</option>
                <option value="desc">DESC (Decrescente)</option>
              </select>
            </div>
          </div>

          <div className="ws-form-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={loading}>
              {loading ? "Filtrando..." : "Aplicar Filtros"}
            </button>
          </div>
        </form>
      ) : null}

      {/* Formulário INSERT */}
      {showInsert ? (
        <form className="dbm-inline-editor" onSubmit={handleInsert}>
          <h4 className="dbm-editor-title">
            {isMongo ? "Inserir Documento (JSON)" : "Novo Registro em " + props.table}
          </h4>

          {isMongo ? (
            <div className="form-group">
              <textarea
                className="form-input form-textarea form-code-editor dbm-small-editor"
                rows={7}
                value={mongoInsertText}
                onChange={function (e) {
                  setMongoInsertText(e.target.value);
                }}
                disabled={saving}
                spellCheck={false}
              />
            </div>
          ) : (
            <div className="row clearfix">
              {insertDrafts.map(function (field, idx) {
                return (
                  <div className="col-2" key={field.key}>
                    <div className="form-group dbm-field-box">
                      <div className="dbm-field-header clearfix">
                        <label className="form-label dbm-field-label">
                          {field.key}{" "}
                          <span className="dbm-type-pill">
                            {field.kind === "enum" ? "ENUM: " + field.rawType : field.rawType}
                          </span>
                          {field.isPrimaryKey ? <span className="dbm-pk-pill">PK</span> : null}
                        </label>
                        {field.nullable ? (
                          <label className="dbm-null-check">
                            <input
                              type="checkbox"
                              checked={field.isNull}
                              onChange={function (e) {
                                updateDraft(setInsertDrafts, idx, { isNull: e.target.checked });
                              }}
                            />{" "}
                            NULL
                          </label>
                        ) : null}
                      </div>
                      {renderTypedInput(field, idx, setInsertDrafts, true)}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="ws-form-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
              {saving ? "Inserindo..." : "Confirmar Inserção"}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={function () {
                setShowInsert(false);
              }}
            >
              Cancelar
            </button>
          </div>
        </form>
      ) : null}

      {/* Formulário UPDATE */}
      {editingRowIdx !== null && tableData && tableData.rows[editingRowIdx] ? (
        <form
          className="dbm-inline-editor"
          onSubmit={function (e) {
            handleUpdate(e, tableData.rows[editingRowIdx]);
          }}
        >
          <h4 className="dbm-editor-title">Editar Registro #{editingRowIdx + 1}</h4>

          <div className="row clearfix">
            {editDrafts.map(function (field, fIdx) {
              if (isRedis && (field.key === "type" || field.key === "ttl")) return null;
              return (
                <div className="col-2" key={field.key + "-" + fIdx}>
                  <div className="form-group dbm-field-box">
                    <div className="dbm-field-header clearfix">
                      <label className="form-label dbm-field-label">
                        {field.key}{" "}
                        <span className="dbm-type-pill">
                          {field.kind === "enum" ? "ENUM: " + field.rawType : field.rawType}
                        </span>
                      </label>
                      <div className="dbm-field-tools">
                        {!field.readOnly && field.nullable ? (
                          <label className="dbm-null-check">
                            <input
                              type="checkbox"
                              checked={field.isNull}
                              onChange={function (e) {
                                updateDraft(setEditDrafts, fIdx, { isNull: e.target.checked });
                              }}
                            />{" "}
                            NULL
                          </label>
                        ) : null}
                        {!field.readOnly && isMongo ? (
                          <select
                            className="dbm-kind-select"
                            value={field.kind}
                            onChange={function (e) {
                              updateDraft(setEditDrafts, fIdx, {
                                kind: e.target.value as TableColumnMeta["inputKind"],
                              });
                            }}
                          >
                            <option value="string">string</option>
                            <option value="number">number</option>
                            <option value="boolean">boolean</option>
                            <option value="json">json</option>
                          </select>
                        ) : null}
                      </div>
                    </div>
                    {renderTypedInput(field, fIdx, setEditDrafts, false)}
                  </div>
                </div>
              );
            })}
          </div>

          {isMongo ? (
            <div className="dbm-add-field clearfix">
              <span className="dbm-add-field-title">Adicionar novo campo ao documento:</span>
              <div className="row clearfix">
                <div className="col-4">
                  <input
                    type="text"
                    className="form-input"
                    placeholder="Nome do campo"
                    value={newMongoKey}
                    onChange={function (e) {
                      setNewMongoKey(e.target.value);
                    }}
                  />
                </div>
                <div className="col-4">
                  <input
                    type="text"
                    className="form-input"
                    placeholder="Valor"
                    value={newMongoVal}
                    onChange={function (e) {
                      setNewMongoVal(e.target.value);
                    }}
                  />
                </div>
                <div className="col-4">
                  <select
                    className="form-input"
                    value={newMongoKind}
                    onChange={function (e) {
                      setNewMongoKind(e.target.value as TableColumnMeta["inputKind"]);
                    }}
                  >
                    <option value="string">string</option>
                    <option value="number">number</option>
                    <option value="boolean">boolean</option>
                    <option value="json">json</option>
                  </select>
                </div>
                <div className="col-4">
                  <button
                    type="button"
                    className="btn btn-secondary btn-block"
                    disabled={!newMongoKey.trim()}
                    onClick={function () {
                      var k = newMongoKey.trim();
                      if (!k || k === "_id") return;
                      setEditDrafts(function (prev) {
                        return prev.concat([
                          {
                            key: k,
                            value: newMongoVal,
                            isNull: false,
                            kind: newMongoKind,
                            rawType: newMongoKind,
                            nullable: true,
                            isPrimaryKey: false,
                            isAutoIncrement: false,
                            readOnly: false,
                          },
                        ]);
                      });
                      setNewMongoKey("");
                      setNewMongoVal("");
                    }}
                  >
                    + Campo
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          <div className="ws-form-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
              {saving ? "Salvando..." : "Salvar Alterações"}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={function () {
                setEditingRowIdx(null);
              }}
            >
              Cancelar
            </button>
          </div>
        </form>
      ) : null}

      {/* Tabela de Dados */}
      {loading ? (
        <div className="ws-service-empty">Carregando registros...</div>
      ) : !tableData || tableData.rows.length === 0 ? (
        <div className="ws-service-empty">
          {hasAnyQueryCustomization
            ? "Nenhum registro encontrado com os filtros aplicados."
            : 'Nenhum registro encontrado em "' +
              props.table +
              '". Clique em "+ Inserir" para adicionar.'}
        </div>
      ) : (
        <div className="table-scroll">
          <table className="stats-table">
            <thead>
              <tr>
                {tableData.columns.map(function (col) {
                  var m = metaMap[col];
                  return (
                    <th key={col}>
                      <span>{col}</span>
                      {m ? (
                        <span className="dbm-th-type">
                          {m.isPrimaryKey ? "PK · " : ""}
                          {m.inputKind === "enum" ? "ENUM" : m.rawType}
                        </span>
                      ) : null}
                    </th>
                  );
                })}
                <th className="ws-col-actions">Ações</th>
              </tr>
            </thead>
            <tbody>
              {tableData.rows.map(function (row, rowIdx) {
                var isConfirming = confirmDeleteIdx === rowIdx;
                return (
                  <tr key={String(rowIdx)}>
                    {tableData.columns.map(function (col) {
                      var m = metaMap[col];
                      var cellVal = row[col];
                      return (
                        <td key={col}>
                          {cellVal === null ? (
                            <span className="dbm-null-val">NULL</span>
                          ) : m && m.inputKind === "enum" ? (
                            <span className="dbm-enum-val">{String(cellVal)}</span>
                          ) : m && m.inputKind === "boolean" ? (
                            <span
                              className={
                                cellVal === true || String(cellVal) === "1"
                                  ? "dbm-bool-true"
                                  : "dbm-bool-false"
                              }
                            >
                              {cellVal === true || String(cellVal) === "1" ? "true" : "false"}
                            </span>
                          ) : (
                            <span className="dbm-cell">{formatCellValue(cellVal)}</span>
                          )}
                        </td>
                      );
                    })}
                    <td className="ws-col-actions">
                      {isConfirming ? (
                        <div className="ws-actions-inline">
                          <button
                            type="button"
                            className="btn btn-danger btn-xs"
                            disabled={saving}
                            onClick={function () {
                              handleDelete(row);
                            }}
                          >
                            Confirmar
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            onClick={function () {
                              setConfirmDeleteIdx(null);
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
                              startEdit(rowIdx, row);
                            }}
                          >
                            Editar
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger-outline btn-xs"
                            onClick={function () {
                              setConfirmDeleteIdx(rowIdx);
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
