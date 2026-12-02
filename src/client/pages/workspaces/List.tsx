import React, { useState } from "react";
import { api, isAbortError } from "../../lib/api";
import { navigate, Page } from "../../lib/page";
import {
  formatDateTime,
  type ApiEnvelope,
  type WorkspaceRecord,
} from "./types";

interface WorkspaceListViewProps {
  initialItems: WorkspaceRecord[];
  initialError: string | null;
}

function WorkspaceListView(props: WorkspaceListViewProps) {
  const [items, setItems] = useState<WorkspaceRecord[]>(props.initialItems);
  const [error, setError] = useState<string | null>(props.initialError);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);

  function go(path: string, event?: React.MouseEvent<HTMLAnchorElement>) {
    if (event) event.preventDefault();
    navigate(path);
  }

  function handleDelete(ws: WorkspaceRecord) {
    setDeletingId(ws.id);
    setError(null);

    api
      .delete<ApiEnvelope<{ id: string; deleted: boolean }>>("/workspaces/" + ws.id)
      .then(function () {
        setItems(function (prev) {
          return prev.filter(function (item) {
            return item.id !== ws.id;
          });
        });
        setConfirmId(null);
        setDeletingId(null);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao remover workspace.");
        setDeletingId(null);
      });
  }

  return (
    <div>
      <div className="section-header clearfix">
        <div className="section-header-left">
          <h1 className="section-title">Workspaces</h1>
          <p className="section-desc">
            Ambientes isolados com diretório próprio e network group Docker dedicado.
          </p>
        </div>
        <div className="section-header-right">
          <a
            href="/workspaces/new"
            className="btn btn-primary"
            onClick={function (e) {
              go("/workspaces/new", e);
            }}
          >
            + Novo Workspace
          </a>
        </div>
      </div>

      {error ? (
        <div className="alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {items.length === 0 ? (
        <div className="panel-card ws-empty">
          <h2 className="ws-empty-title">Nenhum workspace criado ainda</h2>
          <p className="module-desc">
            Crie seu primeiro workspace para gerar automaticamente o diretório e o network group Docker.
          </p>
          <div className="module-actions">
            <a
              href="/workspaces/new"
              className="btn btn-primary"
              onClick={function (e) {
                go("/workspaces/new", e);
              }}
            >
              Criar Workspace
            </a>
          </div>
        </div>
      ) : (
        <div className="panel-card stats-table-card">
          <div className="table-scroll">
            <table className="stats-table">
              <thead>
                <tr>
                  <th>Nome</th>
                  <th>Pasta</th>
                  <th>Criado em</th>
                  <th className="ws-col-actions">Ações</th>
                </tr>
              </thead>
              <tbody>
                {items.map(function (ws) {
                  var isDeleting = deletingId === ws.id;
                  var isConfirming = confirmId === ws.id;

                  return (
                    <tr key={ws.id}>
                      <td>
                        <a
                          href={"/workspaces/" + ws.id}
                          className="ws-link-name"
                          onClick={function (e) {
                            go("/workspaces/" + ws.id, e);
                          }}
                        >
                          {ws.name}
                        </a>
                        {ws.description ? (
                          <div className="ws-desc-inline">{ws.description}</div>
                        ) : null}
                      </td>
                      <td>
                        <code className="ws-code">{ws.path}</code>
                      </td>
                      <td>{formatDateTime(ws.createdAt)}</td>
                      <td className="ws-col-actions">
                        {isConfirming ? (
                          <div className="ws-actions-inline">
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              disabled={isDeleting}
                              onClick={function () {
                                handleDelete(ws);
                              }}
                            >
                              {isDeleting ? "Removendo..." : "Confirmar"}
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              disabled={isDeleting}
                              onClick={function () {
                                setConfirmId(null);
                              }}
                            >
                              Cancelar
                            </button>
                          </div>
                        ) : (
                          <div className="ws-actions-inline">
                            <a
                              href={"/workspaces/" + ws.id}
                              className="btn btn-secondary btn-sm"
                              onClick={function (e) {
                                go("/workspaces/" + ws.id, e);
                              }}
                            >
                              Ver
                            </a>
                            <a
                              href={"/workspaces/" + ws.id + "/edit"}
                              className="btn btn-secondary btn-sm"
                              onClick={function (e) {
                                go("/workspaces/" + ws.id + "/edit", e);
                              }}
                            >
                              Editar
                            </a>
                            <button
                              type="button"
                              className="btn btn-danger-outline btn-sm"
                              onClick={function () {
                                setConfirmId(ws.id);
                              }}
                            >
                              Remover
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
        </div>
      )}
    </div>
  );
}

export default (
  <Page
    url="/workspaces"
    route={async () => {
      var initialItems: WorkspaceRecord[] = [];
      var initialError: string | null = null;

      try {
        var res = await api.get<ApiEnvelope<WorkspaceRecord[]>>("/workspaces");
        if (res && Array.isArray(res.data)) {
          initialItems = res.data;
        }
      } catch (err: any) {
        if (!isAbortError(err)) {
          initialError =
            err && err.message ? err.message : "Erro ao carregar workspaces.";
        }
      }

      return function WorkspacesListPage() {
        return (
          <WorkspaceListView
            initialItems={initialItems}
            initialError={initialError}
          />
        );
      };
    }}
  />
);
