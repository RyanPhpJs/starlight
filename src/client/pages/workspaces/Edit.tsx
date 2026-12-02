import React, { useState } from "react";
import { api, isAbortError } from "../../lib/api";
import { navigate, Page } from "../../lib/page";
import type { ApiEnvelope, WorkspaceDetails, WorkspaceRecord } from "./types";

interface WorkspaceEditViewProps {
  workspace: WorkspaceDetails | null;
  initialError: string | null;
}

function WorkspaceEditView(props: WorkspaceEditViewProps) {
  var ws = props.workspace;

  const [name, setName] = useState(ws ? ws.name : "");
  const [description, setDescription] = useState(ws ? ws.description : "");
  const [error, setError] = useState<string | null>(props.initialError);
  const [submitting, setSubmitting] = useState(false);

  if (!ws) {
    return (
      <div>
        <div className="section-header clearfix">
          <div className="section-header-left">
            <h1 className="section-title">Editar Workspace</h1>
          </div>
          <div className="section-header-right">
            <a
              href="/workspaces"
              className="btn btn-secondary"
              onClick={function (e) {
                e.preventDefault();
                navigate("/workspaces");
              }}
            >
              Voltar
            </a>
          </div>
        </div>
        <div className="alert-error" role="alert">
          {error || "Workspace não encontrado."}
        </div>
      </div>
    );
  }

  var currentWs = ws;

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();

    var trimmedName = name.trim();
    if (trimmedName.length < 2) {
      setError("Informe um nome com pelo menos 2 caracteres.");
      return;
    }

    setSubmitting(true);
    setError(null);

    api
      .put<ApiEnvelope<WorkspaceRecord>>("/workspaces/" + currentWs.id, {
        name: trimmedName,
        description: description.trim(),
      })
      .then(function () {
        navigate("/workspaces/" + currentWs.id);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao atualizar workspace.");
        setSubmitting(false);
      });
  }

  return (
    <div>
      <div className="section-header clearfix">
        <div className="section-header-left">
          <h1 className="section-title">Editar Workspace</h1>
          <p className="section-desc">
            ID: <code>{currentWs.id}</code> · Network Group:{" "}
            <code>{currentWs.networkGroup.name}</code>
          </p>
        </div>
        <div className="section-header-right">
          <a
            href={"/workspaces/" + currentWs.id}
            className="btn btn-secondary"
            onClick={function (e) {
              e.preventDefault();
              navigate("/workspaces/" + currentWs.id);
            }}
          >
            Voltar
          </a>
        </div>
      </div>

      <div className="panel-card ws-form-card">
        {error ? (
          <div className="alert-error" role="alert">
            {error}
          </div>
        ) : null}

        <form onSubmit={handleSubmit}>
          <div className="form-group">
            <label className="form-label" htmlFor="ws-edit-name">
              Nome do Workspace
            </label>
            <input
              id="ws-edit-name"
              type="text"
              className="form-input"
              maxLength={80}
              value={name}
              onChange={function (e) {
                setName(e.target.value);
              }}
              disabled={submitting}
              autoFocus
            />
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="ws-edit-description">
              Descrição
            </label>
            <textarea
              id="ws-edit-description"
              className="form-input form-textarea"
              maxLength={500}
              rows={4}
              value={description}
              onChange={function (e) {
                setDescription(e.target.value);
              }}
              disabled={submitting}
            />
          </div>

          <div className="ws-form-actions">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting}
            >
              {submitting ? "Salvando..." : "Salvar Alterações"}
            </button>
            <a
              href={"/workspaces/" + currentWs.id}
              className="btn btn-secondary"
              onClick={function (e) {
                e.preventDefault();
                navigate("/workspaces/" + currentWs.id);
              }}
            >
              Cancelar
            </a>
          </div>
        </form>
      </div>
    </div>
  );
}

export default (
  <Page
    url="/workspaces/:id/edit"
    route={async (params) => {
      var workspace: WorkspaceDetails | null = null;
      var initialError: string | null = null;

      try {
        var res = await api.get<ApiEnvelope<WorkspaceDetails>>(
          "/workspaces/" + params.id
        );
        if (res && res.data) {
          workspace = res.data;
        }
      } catch (err: any) {
        if (!isAbortError(err)) {
          initialError =
            err && err.message ? err.message : "Erro ao carregar workspace.";
        }
      }

      return function WorkspaceEditPage() {
        return (
          <WorkspaceEditView workspace={workspace} initialError={initialError} />
        );
      };
    }}
  />
);
