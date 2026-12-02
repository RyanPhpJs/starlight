import React, { useEffect, useState } from "react";
import { api, isAbortError } from "../../../lib/api";
import type { ApiEnvelope, WorkspaceDatabaseEngine } from "../types";
import {
  defaultQueryExample,
  type QueryExecutionResult,
} from "./types";

interface QueryConsoleTabProps {
  apiBase: string;
  engine: WorkspaceDatabaseEngine;
  databases: string[];
  selectedDb: string;
  selectedTable: string;
  onSelectDb: (dbName: string) => void;
  onError: (msg: string | null) => void;
  onInfo: (msg: string | null) => void;
}

export function QueryConsoleTab(props: QueryConsoleTabProps) {
  const [queryText, setQueryText] = useState<string>(function () {
    return defaultQueryExample(props.engine, props.selectedTable || null);
  });
  const [runningMode, setRunningMode] = useState<
    null | "query" | "explain_query" | "analyze_query"
  >(null);
  const [result, setResult] = useState<QueryExecutionResult | null>(null);
  const [showRawJson, setShowRawJson] = useState(false);

  var isRedis = props.engine === "redis";
  var isMongo = props.engine === "mongodb";

  useEffect(
    function () {
      if (props.selectedTable) {
        setQueryText(defaultQueryExample(props.engine, props.selectedTable));
      }
    },
    [props.selectedTable]
  );

  function executeAction(action: "query" | "explain_query" | "analyze_query") {
    var targetDb = props.selectedDb || (props.databases[0] || "");
    if (!targetDb || !queryText.trim()) return;

    setRunningMode(action);
    props.onError(null);
    props.onInfo(null);

    api
      .post<ApiEnvelope<QueryExecutionResult>>(props.apiBase + "/query", {
        action: action,
        database: targetDb,
        table: props.selectedTable || undefined,
        query: queryText,
      })
      .then(function (res) {
        setResult(res && res.data ? res.data : { ok: true, columns: [], rows: [], output: "OK" });
        if (!props.selectedDb) props.onSelectDb(targetDb);
        setRunningMode(null);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setResult(null);
        props.onError(err && err.message ? err.message : "Erro ao executar consulta.");
        setRunningMode(null);
      });
  }

  var analysis = result && result.analysis ? result.analysis : null;

  return (
    <div>
      <div className="row clearfix">
        <div className="col-2">
          <div className="form-group">
            <label className="form-label" htmlFor="console-db-select">
              Banco alvo
            </label>
            <select
              id="console-db-select"
              className="form-input"
              value={props.selectedDb || (props.databases[0] || "")}
              onChange={function (e) {
                props.onSelectDb(e.target.value);
              }}
            >
              {props.databases.map(function (dbName) {
                return (
                  <option key={dbName} value={dbName}>
                    {dbName}
                  </option>
                );
              })}
            </select>
          </div>
        </div>
      </div>

      <div className="form-group">
        <label className="form-label" htmlFor="dbm-query-input">
          {isMongo
            ? "Comando MongoDB (mongosh)"
            : isRedis
              ? "Comando Redis"
              : "Consulta SQL (SELECT, INSERT, UPDATE, DELETE, CREATE...)"}
        </label>
        <textarea
          id="dbm-query-input"
          className="form-input form-textarea form-code-editor"
          rows={7}
          value={queryText}
          onChange={function (e) {
            setQueryText(e.target.value);
          }}
          disabled={runningMode !== null}
          spellCheck={false}
        />
      </div>

      <div className="ws-form-actions dbm-query-actions">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={runningMode !== null || !queryText.trim()}
          onClick={function () {
            executeAction("query");
          }}
        >
          {runningMode === "query" ? "Executando..." : "Executar"}
        </button>

        {!isRedis ? (
          <>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={runningMode !== null || !queryText.trim()}
              title="Exibe o plano de execução estimado sem rodar mutações"
              onClick={function () {
                executeAction("explain_query");
              }}
            >
              {runningMode === "explain_query" ? "Planejando..." : "Explain Query"}
            </button>

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={runningMode !== null || !queryText.trim()}
              title="Executa a consulta coletando tempos reais, linhas e buffers (com rollback seguro no PostgreSQL)"
              onClick={function () {
                executeAction("analyze_query");
              }}
            >
              {runningMode === "analyze_query" ? "Analisando..." : "Analyze Query"}
            </button>
          </>
        ) : null}
      </div>

      {/* Painel visual de EXPLAIN / ANALYZE */}
      {analysis ? (
        <div className="dbm-analysis-box">
          <div className="dbm-analysis-header clearfix">
            <span className="dbm-analysis-title">
              {analysis.mode === "analyze"
                ? "Analyze Query (Execução Real)"
                : "Explain Query (Plano Estimado)"}
            </span>
            {analysis.rawJson ? (
              <button
                type="button"
                className="btn btn-secondary btn-xs dbm-analysis-toggle"
                onClick={function () {
                  setShowRawJson(!showRawJson);
                }}
              >
                {showRawJson ? "Ver Resumo" : "Ver JSON Bruto"}
              </button>
            ) : null}
          </div>

          {/* Métricas resumo */}
          <div className="dbm-metric-strip">
            {analysis.planningTimeMs !== undefined ? (
              <div className="dbm-metric-card">
                <span className="dbm-metric-label">Planejamento</span>
                <strong className="dbm-metric-val">
                  {analysis.planningTimeMs.toFixed(2)} ms
                </strong>
              </div>
            ) : null}
            {analysis.executionTimeMs !== undefined ? (
              <div className="dbm-metric-card">
                <span className="dbm-metric-label">Execução</span>
                <strong className="dbm-metric-val">
                  {analysis.executionTimeMs.toFixed(2)} ms
                </strong>
              </div>
            ) : null}
            {analysis.totalCost !== undefined ? (
              <div className="dbm-metric-card">
                <span className="dbm-metric-label">Custo Estimado</span>
                <strong className="dbm-metric-val">{analysis.totalCost.toFixed(2)}</strong>
              </div>
            ) : null}
            {analysis.estimatedRows !== undefined || analysis.actualRows !== undefined ? (
              <div className="dbm-metric-card">
                <span className="dbm-metric-label">Linhas (Est. / Real)</span>
                <strong className="dbm-metric-val">
                  {analysis.estimatedRows !== undefined ? analysis.estimatedRows : "-"} /{" "}
                  {analysis.actualRows !== undefined ? analysis.actualRows : "-"}
                </strong>
              </div>
            ) : null}
            {analysis.sharedHitBlocks !== undefined || analysis.sharedReadBlocks !== undefined ? (
              <div className="dbm-metric-card">
                <span className="dbm-metric-label">Buffers (Hit / Read)</span>
                <strong className="dbm-metric-val">
                  {analysis.sharedHitBlocks || 0} / {analysis.sharedReadBlocks || 0}
                </strong>
              </div>
            ) : null}
          </div>

          {/* Alertas de Performance */}
          {analysis.warnings.length > 0 ? (
            <div className="alert-warn dbm-analysis-warn">
              <strong>Alertas de Performance:</strong>
              <ul className="dbm-warn-list">
                {analysis.warnings.map(function (w, idx) {
                  return <li key={String(idx)}>{w}</li>;
                })}
              </ul>
            </div>
          ) : null}

          {showRawJson && analysis.rawJson ? (
            <pre className="code-output">
              {JSON.stringify(analysis.rawJson, null, 2)}
            </pre>
          ) : analysis.nodes.length > 0 ? (
            <div className="table-scroll">
              <table className="stats-table">
                <thead>
                  <tr>
                    <th>Operação</th>
                    <th>Tabela / Índice</th>
                    <th>Custo</th>
                    <th>Linhas (Est. / Real)</th>
                    <th>Tempo (ms)</th>
                    <th>Detalhes</th>
                  </tr>
                </thead>
                <tbody>
                  {analysis.nodes.map(function (n, idx) {
                    var padLeft = n.depth * 16;
                    var isWarnNode =
                      n.nodeType === "Seq Scan" ||
                      n.nodeType === "COLLSCAN" ||
                      n.nodeType === "ALL";
                    return (
                      <tr key={String(idx)}>
                        <td>
                          <span style={{ paddingLeft: padLeft + "px" }}>
                            {n.depth > 0 ? "↳ " : ""}
                            <strong className={isWarnNode ? "dbm-node-warn" : ""}>
                              {n.nodeType}
                            </strong>
                          </span>
                        </td>
                        <td>
                          {n.relationName ? <code className="ws-code">{n.relationName}</code> : "-"}
                          {n.indexName ? (
                            <span className="dbm-idx-tag">{n.indexName}</span>
                          ) : null}
                        </td>
                        <td>
                          {n.totalCost !== undefined
                            ? (n.startupCost || 0).toFixed(1) + ".." + n.totalCost.toFixed(1)
                            : "-"}
                        </td>
                        <td>
                          {n.planRows !== undefined ? n.planRows : "-"}
                          {n.actualRows !== undefined ? " / " + n.actualRows : ""}
                        </td>
                        <td>
                          {n.actualTotalTime !== undefined
                            ? n.actualTotalTime.toFixed(3)
                            : "-"}
                        </td>
                        <td>
                          {n.indexCond ? (
                            <div className="dbm-plan-detail">
                              <strong>Index:</strong> {n.indexCond}
                            </div>
                          ) : null}
                          {n.filter ? (
                            <div className="dbm-plan-detail">
                              <strong>Filter:</strong> {n.filter}
                            </div>
                          ) : null}
                          {!n.indexCond && !n.filter ? "-" : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Saída textual padrão */}
      {result && result.output ? (
        <div className="img-log-card">
          <label className="form-label">
            {analysis ? "Plano Textual:" : "Resultado:"}
          </label>
          <pre className="code-output">{result.output}</pre>
        </div>
      ) : null}
    </div>
  );
}
