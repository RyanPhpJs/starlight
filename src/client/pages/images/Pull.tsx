import React, { useState } from "react";
import { api, isAbortError } from "../../lib/api";
import { navigate, Page } from "../../lib/page";
import { MarkdownPreview } from "./MarkdownPreview";
import type { ApiEnvelope, DockerHubReadmeInfo, ImageRecord } from "./types";

function ImagePullView() {
  const [imageQuery, setImageQuery] = useState("");
  const [description, setDescription] = useState("");
  const [readmeInfo, setReadmeInfo] = useState<DockerHubReadmeInfo | null>(null);
  const [loadingReadme, setLoadingReadme] = useState(false);
  const [pulling, setPulling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function handleLoadReadme(event?: React.FormEvent<HTMLFormElement>) {
    if (event) event.preventDefault();
    var target = imageQuery.trim();
    if (!target) {
      setError("Informe o nome de uma imagem (ex.: nginx, node:20-alpine, codercom/code-server).");
      return;
    }

    setLoadingReadme(true);
    setError(null);

    api
      .get<ApiEnvelope<DockerHubReadmeInfo>>("/images/readme", {
        params: { image: target },
      })
      .then(function (res) {
        if (res && res.data) {
          setReadmeInfo(res.data);
          if (!description && res.data.description) {
            setDescription(res.data.description);
          }
        }
        setLoadingReadme(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setReadmeInfo(null);
        setError(
          err && err.message ? err.message : "Erro ao carregar README do Docker Hub."
        );
        setLoadingReadme(false);
      });
  }

  function handleSelectTag(tag: string) {
    if (!readmeInfo) return;
    var baseRepo =
      readmeInfo.namespace === "library"
        ? readmeInfo.name
        : readmeInfo.namespace + "/" + readmeInfo.name;
    setImageQuery(baseRepo + ":" + tag);
  }

  function handlePull() {
    var target = imageQuery.trim();
    if (!target) {
      setError("Informe a imagem que deseja baixar.");
      return;
    }

    setPulling(true);
    setError(null);

    api
      .post<ApiEnvelope<ImageRecord>>("/images/pull", {
        image: target,
        description: description.trim(),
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
        setError(err && err.message ? err.message : "Erro ao baixar imagem.");
        setPulling(false);
      });
  }

  return (
    <div>
      <div className="section-header clearfix">
        <div className="section-header-left">
          <h1 className="section-title">Baixar Imagem (Docker Hub)</h1>
          <p className="section-desc">
            Consulte o <code>README.md</code> oficial da imagem no Docker Hub antes de baixar via Docker.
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

      {error ? (
        <div className="alert-error" role="alert">
          {error}
        </div>
      ) : null}

      <div className="panel-card">
        <form onSubmit={handleLoadReadme}>
          <div className="row clearfix">
            <div className="col-2">
              <div className="form-group">
                <label className="form-label" htmlFor="pull-image">
                  Imagem (nome ou usuario/repo:tag)
                </label>
                <input
                  id="pull-image"
                  type="text"
                  className="form-input"
                  placeholder="Ex.: nginx, alpine:latest, codercom/code-server"
                  value={imageQuery}
                  onChange={function (e) {
                    setImageQuery(e.target.value);
                  }}
                  disabled={pulling}
                  autoFocus
                />
              </div>
            </div>

            <div className="col-2">
              <div className="form-group">
                <label className="form-label" htmlFor="pull-desc">
                  Descrição no painel (opcional)
                </label>
                <input
                  id="pull-desc"
                  type="text"
                  className="form-input"
                  placeholder="Descrição exibida na lista de imagens"
                  maxLength={500}
                  value={description}
                  onChange={function (e) {
                    setDescription(e.target.value);
                  }}
                  disabled={pulling}
                />
              </div>
            </div>
          </div>

          <div className="ws-actions-inline">
            <button
              type="submit"
              className="btn btn-secondary"
              disabled={loadingReadme || pulling}
            >
              {loadingReadme ? "Buscando README..." : "Ver README.md"}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={pulling || loadingReadme}
              onClick={handlePull}
            >
              {pulling ? "Baixando imagem..." : "Baixar Imagem"}
            </button>
          </div>
        </form>
      </div>

      {readmeInfo ? (
        <div className="panel-card img-readme-card">
          <div className="module-header clearfix">
            <h2 className="module-title">
              README.md — {readmeInfo.repository}
            </h2>
            <span className="module-badge">
              ★ {readmeInfo.starCount} · {readmeInfo.pullCount.toLocaleString()} pulls
            </span>
          </div>

          {readmeInfo.description ? (
            <p className="img-readme-summary">{readmeInfo.description}</p>
          ) : null}

          {readmeInfo.tags.length > 0 ? (
            <div className="img-tags-box">
              <span className="img-tags-label">Tags recentes (clique para selecionar):</span>
              <div>
                {readmeInfo.tags.map(function (t) {
                  return (
                    <button
                      type="button"
                      key={t}
                      className="btn btn-secondary btn-sm img-tag-pill"
                      onClick={function () {
                        handleSelectTag(t);
                      }}
                    >
                      {t}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="img-readme-body">
            <MarkdownPreview markdown={readmeInfo.readme} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default (
  <Page
    url="/images/pull"
    route={() => {
      return function ImagePullPage() {
        return <ImagePullView />;
      };
    }}
  />
);
