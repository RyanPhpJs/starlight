import React, { useState } from "react";
import { api, isAbortError } from "../../lib/api";
import { navigate, Page } from "../../lib/page";
import type { ApiEnvelope, WorkspaceRecord } from "./types";

function WorkspaceCreateView() {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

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
      .post<ApiEnvelope<WorkspaceRecord>>("/workspaces", {
        name: trimmedName,
        description: description.trim(),
      })
      .then(function (res) {
        if (res && res.data && res.data.id) {
          navigate("/workspaces/" + res.data.id);
          return;
        }
        navigate("/workspaces");
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao criar workspace.");
        setSubmitting(false);
      });
  }

  return (
    <div>
      <div className="section-header clearfix">
        <div className="section-header-left">
          <h1 className="section-title">Novo Workspace</h1>
          <p className="section-desc">
            Cria automaticamente um ID UUID v7, pasta exclusiva e network group Docker.
          </p>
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

      <div className="panel-card ws-form-card">
        {error ? (
          <div className="alert-error" role="alert">
            {error}
          </div>
        ) : null}

        <form onSubmit={handleSubmit}>
          <div className="form-group">
            <label className="form-label" htmlFor="ws-name">
              Nome do Workspace
            </label>
            <input
              id="ws-name"
              type="text"
              className="form-input"
              placeholder="Ex.: Projeto Web, Ambiente Dev"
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
            <label className="form-label" htmlFor="ws-description">
              Descrição (opcional)
            </label>
            <textarea
              id="ws-description"
              className="form-input form-textarea"
              placeholder="Descreva os serviços ou propósito deste workspace..."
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
              {submitting ? "Criando..." : "Criar Workspace"}
            </button>
            <a
              href="/workspaces"
              className="btn btn-secondary"
              onClick={function (e) {
                e.preventDefault();
                navigate("/workspaces");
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
    url="/workspaces/new"
    route={() => {
      return function WorkspaceCreatePage() {
        return <WorkspaceCreateView />;
      };
    }}
  />
);
