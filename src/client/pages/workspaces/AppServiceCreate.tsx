import React, { useState } from "react";
import { api, isAbortError } from "../../lib/api";
import { navigate, Page } from "../../lib/page";
import type { ApiEnvelope } from "./types";

interface ManagedImageOption {
  id: string;
  imageRef: string;
  description: string;
}

interface AppServiceCreateViewProps {
  workspaceId: string;
  availableImages: ManagedImageOption[];
}

function AppServiceCreateView(props: AppServiceCreateViewProps) {
  const [name, setName] = useState("");
  const [image, setImage] = useState(
    props.availableImages.length > 0
      ? props.availableImages[0].imageRef
      : "node:20-alpine"
  );
  const [command, setCommand] = useState("");
  const [containerWorkDir, setContainerWorkDir] = useState("/home/container");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    var trimmedName = name.trim();
    var trimmedImage = image.trim();

    if (trimmedName.length < 2) {
      setError("Informe um nome com pelo menos 2 caracteres.");
      return;
    }
    if (!trimmedImage) {
      setError("Informe a imagem Docker do serviço.");
      return;
    }

    setSubmitting(true);
    setError(null);

    api
      .post<ApiEnvelope<{ id: string }>>(
        "/workspaces/" + props.workspaceId + "/services",
        {
          name: trimmedName,
          image: trimmedImage,
          command: command.trim(),
          containerWorkDir: containerWorkDir.trim() || "/home/container",
        }
      )
      .then(function (res) {
        if (res && res.data && res.data.id) {
          navigate("/workspaces/" + props.workspaceId + "/services/" + res.data.id);
          return;
        }
        navigate("/workspaces/" + props.workspaceId);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao criar serviço.");
        setSubmitting(false);
      });
  }

  return (
    <div>
      <div className="section-header clearfix">
        <div className="section-header-left">
          <h1 className="section-title">Novo Serviço de App</h1>
          <p className="section-desc">
            Crie um serviço (ex.: Node.js, Python, API, Code-Server) conectado à rede do workspace.
          </p>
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

      <div className="panel-card img-form-card">
        {error ? (
          <div className="alert-error" role="alert">
            {error}
          </div>
        ) : null}

        <form onSubmit={handleSubmit}>
          <div className="form-group">
            <label className="form-label" htmlFor="svc-name">
              Nome do Serviço
            </label>
            <input
              id="svc-name"
              type="text"
              className="form-input"
              placeholder="Ex.: api-node, web-frontend"
              maxLength={80}
              value={name}
              onChange={function (e) {
                setName(e.target.value);
              }}
              disabled={submitting}
              autoFocus
            />
            <p className="status-note">
              Após criar o serviço, configure portas exportadas para o host no módulo{" "}
              <strong>Rede</strong> e roteamento HTTP/HTTPS em <strong>Domínios</strong>.
            </p>
          </div>

          {props.availableImages.length > 0 ? (
            <div className="form-group">
              <label className="form-label" htmlFor="svc-image-select">
                Selecionar imagem do painel (opcional)
              </label>
              <select
                id="svc-image-select"
                className="form-input"
                value={
                  props.availableImages.some(function (i) {
                    return i.imageRef === image;
                  })
                    ? image
                    : ""
                }
                onChange={function (e) {
                  if (e.target.value) setImage(e.target.value);
                }}
                disabled={submitting}
              >
                <option value="">-- Selecionar imagem cadastrada --</option>
                {props.availableImages.map(function (img) {
                  return (
                    <option key={img.id} value={img.imageRef}>
                      {img.imageRef}
                      {img.description ? " — " + img.description : ""}
                    </option>
                  );
                })}
              </select>
            </div>
          ) : null}

          <div className="form-group">
            <label className="form-label" htmlFor="svc-image">
              Imagem Docker
            </label>
            <input
              id="svc-image"
              type="text"
              className="form-input"
              placeholder="Ex.: node:20-alpine, python:3.12-slim"
              value={image}
              onChange={function (e) {
                setImage(e.target.value);
              }}
              disabled={submitting}
            />
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="svc-workdir">
              Workdir no Container (Bind Mount)
            </label>
            <input
              id="svc-workdir"
              type="text"
              className="form-input"
              placeholder="/home/container"
              value={containerWorkDir}
              onChange={function (e) {
                setContainerWorkDir(e.target.value);
              }}
              disabled={submitting}
            />
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="svc-cmd">
              Comando Inicial (opcional)
            </label>
            <input
              id="svc-cmd"
              type="text"
              className="form-input"
              placeholder="Ex.: npm start ou node index.js"
              value={command}
              onChange={function (e) {
                setCommand(e.target.value);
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
              {submitting ? "Criando..." : "Criar Serviço"}
            </button>
            <a
              href={"/workspaces/" + props.workspaceId}
              className="btn btn-secondary"
              onClick={function (e) {
                e.preventDefault();
                navigate("/workspaces/" + props.workspaceId);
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
    url="/workspaces/:id/services/new"
    route={async (params) => {
      var availableImages: ManagedImageOption[] = [];
      try {
        var res = await api.get<ApiEnvelope<ManagedImageOption[]>>("/images");
        if (res && Array.isArray(res.data)) {
          availableImages = res.data;
        }
      } catch {
        availableImages = [];
      }

      return function AppServiceCreatePage() {
        return (
          <AppServiceCreateView
            workspaceId={params.id}
            availableImages={availableImages}
          />
        );
      };
    }}
  />
);
