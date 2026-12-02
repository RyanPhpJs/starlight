import React, { useState } from "react";
import { api, isAbortError } from "../../lib/api";
import { navigate, Page } from "../../lib/page";
import type { ApiEnvelope, ImageDetails, ImageRecord } from "./types";

interface ImageEditViewProps {
  image: ImageDetails | null;
  initialError: string | null;
}

function ImageEditView(props: ImageEditViewProps) {
  var img = props.image;

  const [name, setName] = useState(img ? img.name : "");
  const [tag, setTag] = useState(img ? img.tag : "latest");
  const [description, setDescription] = useState(img ? img.description : "");
  const [dockerfile, setDockerfile] = useState(img && img.dockerfile ? img.dockerfile : "");
  const [error, setError] = useState<string | null>(props.initialError);
  const [submitting, setSubmitting] = useState(false);

  if (!img) {
    return (
      <div>
        <div className="section-header clearfix">
          <div className="section-header-left">
            <h1 className="section-title">Editar Imagem</h1>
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
        <div className="alert-error" role="alert">
          {error || "Imagem não encontrada."}
        </div>
      </div>
    );
  }

  var currentImg = img;
  var isDockerfile = currentImg.source === "dockerfile";

  function save(rebuildAfter: boolean) {
    if (isDockerfile && !name.trim()) {
      setError("Informe o nome da imagem.");
      return;
    }
    if (isDockerfile && !dockerfile.trim()) {
      setError("O conteúdo do Dockerfile não pode ficar vazio.");
      return;
    }

    setSubmitting(true);
    setError(null);

    var payload: Record<string, unknown> = {
      description: description.trim(),
    };

    if (isDockerfile) {
      payload.name = name.trim();
      payload.tag = tag.trim() || "latest";
      payload.dockerfile = dockerfile;
    }

    api
      .put<ApiEnvelope<ImageRecord>>("/images/" + currentImg.id, payload)
      .then(function () {
        if (rebuildAfter && isDockerfile) {
          return api.post<ApiEnvelope<ImageRecord>>(
            "/images/" + currentImg.id + "/build"
          );
        }
        return null;
      })
      .then(function () {
        navigate("/images/" + currentImg.id);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao salvar alterações.");
        setSubmitting(false);
      });
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    save(false);
  }

  return (
    <div>
      <div className="section-header clearfix">
        <div className="section-header-left">
          <h1 className="section-title">Editar Imagem</h1>
          <p className="section-desc">
            <code>{currentImg.imageRef}</code> · ID: <code>{currentImg.id}</code>
          </p>
        </div>
        <div className="section-header-right">
          <a
            href={"/images/" + currentImg.id}
            className="btn btn-secondary"
            onClick={function (e) {
              e.preventDefault();
              navigate("/images/" + currentImg.id);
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
          {isDockerfile ? (
            <div className="row clearfix">
              <div className="col-2">
                <div className="form-group">
                  <label className="form-label" htmlFor="img-edit-name">
                    Nome da Imagem
                  </label>
                  <input
                    id="img-edit-name"
                    type="text"
                    className="form-input"
                    maxLength={128}
                    value={name}
                    onChange={function (e) {
                      setName(e.target.value);
                    }}
                    disabled={submitting}
                  />
                </div>
              </div>

              <div className="col-2">
                <div className="form-group">
                  <label className="form-label" htmlFor="img-edit-tag">
                    Tag
                  </label>
                  <input
                    id="img-edit-tag"
                    type="text"
                    className="form-input"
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
          ) : null}

          <div className="form-group">
            <label className="form-label" htmlFor="img-edit-desc">
              Descrição
            </label>
            <input
              id="img-edit-desc"
              type="text"
              className="form-input"
              maxLength={500}
              value={description}
              onChange={function (e) {
                setDescription(e.target.value);
              }}
              disabled={submitting}
            />
          </div>

          {isDockerfile ? (
            <div className="form-group">
              <label className="form-label" htmlFor="img-edit-dockerfile">
                Dockerfile
              </label>
              <textarea
                id="img-edit-dockerfile"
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
          ) : null}

          <div className="ws-form-actions">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting}
            >
              {submitting ? "Salvando..." : "Salvar Alterações"}
            </button>
            {isDockerfile ? (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={submitting}
                onClick={function () {
                  save(true);
                }}
              >
                {submitting ? "Processando..." : "Salvar e Rebuildar"}
              </button>
            ) : null}
            <a
              href={"/images/" + currentImg.id}
              className="btn btn-secondary"
              onClick={function (e) {
                e.preventDefault();
                navigate("/images/" + currentImg.id);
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
    url="/images/:id/edit"
    route={async (params) => {
      var image: ImageDetails | null = null;
      var initialError: string | null = null;

      try {
        var res = await api.get<ApiEnvelope<ImageDetails>>("/images/" + params.id);
        if (res && res.data) {
          image = res.data;
        }
      } catch (err: any) {
        if (!isAbortError(err)) {
          initialError =
            err && err.message ? err.message : "Erro ao carregar imagem.";
        }
      }

      return function ImageEditPage() {
        return <ImageEditView image={image} initialError={initialError} />;
      };
    }}
  />
);
