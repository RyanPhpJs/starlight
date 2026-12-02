import React, { useState } from "react";
import { api, isAbortError } from "../../lib/api";
import { navigate, Page } from "../../lib/page";
import type { ApiEnvelope, ImageRecord } from "./types";

var DEFAULT_DOCKERFILE =
  "FROM alpine:latest\n" +
  "WORKDIR /app\n" +
  "RUN apk add --no-cache curl\n" +
  'CMD ["sh"]\n';

function ImageCreateView() {
  const [name, setName] = useState("");
  const [tag, setTag] = useState("latest");
  const [description, setDescription] = useState("");
  const [dockerfile, setDockerfile] = useState(DEFAULT_DOCKERFILE);
  const [buildNow, setBuildNow] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();

    var trimmedName = name.trim();
    if (!trimmedName) {
      setError("Informe o nome da imagem.");
      return;
    }
    if (!dockerfile.trim()) {
      setError("Informe o conteúdo do Dockerfile.");
      return;
    }

    setSubmitting(true);
    setError(null);

    api
      .post<ApiEnvelope<ImageRecord>>("/images", {
        name: trimmedName,
        tag: tag.trim() || "latest",
        description: description.trim(),
        dockerfile: dockerfile,
        buildNow: buildNow,
      })
      .then(function (res) {
        if (res && res.data && res.data.id) {
          navigate("/images/" + res.data.id);
          return;
        }
        navigate("/images");
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao criar imagem.");
        setSubmitting(false);
      });
  }

  return (
    <div>
      <div className="section-header clearfix">
        <div className="section-header-left">
          <h1 className="section-title">Nova Imagem (Dockerfile)</h1>
          <p className="section-desc">
            Salve um script Dockerfile em <code>db/images.lmdb</code> e faça o build diretamente via Docker.
          </p>
        </div>
        <div className="section-header-right">
          <a
            href="/images"
            className="btn btn-secondary"
            onClick={function (e) {
              e.preventDefault();
              navigate("/images");
            }}
          >
            Voltar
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
          <div className="row clearfix">
            <div className="col-2">
              <div className="form-group">
                <label className="form-label" htmlFor="img-name">
                  Nome da Imagem
                </label>
                <input
                  id="img-name"
                  type="text"
                  className="form-input"
                  placeholder="Ex.: meu-node, starlight/code-dev"
                  maxLength={128}
                  value={name}
                  onChange={function (e) {
                    setName(e.target.value);
                  }}
                  disabled={submitting}
                  autoFocus
                />
              </div>
            </div>

            <div className="col-2">
              <div className="form-group">
                <label className="form-label" htmlFor="img-tag">
                  Tag
                </label>
                <input
                  id="img-tag"
                  type="text"
                  className="form-input"
                  placeholder="latest"
                  maxLength={128}
                  value={tag}
                  onChange={function (e) {
                    setTag(e.target.value);
                  }}
                  disabled={submitting}
                />
              </div>
            </div>
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="img-desc">
              Descrição (opcional)
            </label>
            <input
              id="img-desc"
              type="text"
              className="form-input"
              placeholder="Ex.: Ambiente customizado com Node + ferramentas CLI"
              maxLength={500}
              value={description}
              onChange={function (e) {
                setDescription(e.target.value);
              }}
              disabled={submitting}
            />
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="img-dockerfile">
              Dockerfile
            </label>
            <textarea
              id="img-dockerfile"
              className="form-input form-textarea form-code-editor"
              rows={12}
              value={dockerfile}
              onChange={function (e) {
                setDockerfile(e.target.value);
              }}
              disabled={submitting}
              spellCheck={false}
            />
          </div>

          <div className="form-group">
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={buildNow}
                onChange={function (e) {
                  setBuildNow(e.target.checked);
                }}
                disabled={submitting}
              />{" "}
              Buildar imagem no Docker imediatamente após salvar
            </label>
          </div>

          <div className="ws-form-actions">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting}
            >
              {submitting
                ? buildNow
                  ? "Salvando e Buildando..."
                  : "Salvando..."
                : buildNow
                  ? "Salvar e Buildar"
                  : "Salvar Dockerfile"}
            </button>
            <a
              href="/images"
              className="btn btn-secondary"
              onClick={function (e) {
                e.preventDefault();
                navigate("/images");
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
    url="/images/new"
    route={() => {
      return function ImageCreatePage() {
        return <ImageCreateView />;
      };
    }}
  />
);
