import React, { useState } from "react";
import { api, isAbortError } from "../../lib/api";
import { navigate, Page } from "../../lib/page";
import {
  buildStatusLabel,
  formatBytes,
  formatDateTime,
  sourceLabel,
  type ApiEnvelope,
  type ImageDetails,
  type ImageRecord,
} from "./types";

interface ImageDetailViewProps {
  initialImage: ImageDetails | null;
  initialError: string | null;
}

function ImageDetailView(props: ImageDetailViewProps) {
  const [image, setImage] = useState<ImageDetails | null>(props.initialImage);
  const [error, setError] = useState<string | null>(props.initialError);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);
  const [building, setBuilding] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  if (!image) {
    return (
      <div>
        <div className="section-header clearfix">
          <div className="section-header-left">
            <h1 className="section-title">Imagem</h1>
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
              Voltar para Lista
            </a>
          </div>
        </div>
        <div className="alert-error" role="alert">
          {error || "Imagem não encontrada."}
        </div>
      </div>
    );
  }

  var currentImg = image;

  function handleBuild() {
    setBuilding(true);
    setError(null);
    setInfoMessage(null);

    api
      .post<ApiEnvelope<ImageRecord>>("/images/" + currentImg.id + "/build")
      .then(function () {
        return api.get<ApiEnvelope<ImageDetails>>("/images/" + currentImg.id);
      })
      .then(function (detailRes) {
        if (detailRes && detailRes.data) {
          setImage(detailRes.data);
        }
        setInfoMessage("Build concluído com sucesso.");
        setBuilding(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao buildar imagem.");
        // Recarrega detalhes para mostrar lastBuildLog atualizado mesmo em caso de erro
        api
          .get<ApiEnvelope<ImageDetails>>("/images/" + currentImg.id)
          .then(function (detailRes) {
            if (detailRes && detailRes.data) setImage(detailRes.data);
          })
          .catch(function () {});
        setBuilding(false);
      });
  }

  function handleDelete() {
    setDeleting(true);
    setError(null);

    api
      .delete("/images/" + currentImg.id)
      .then(function () {
        navigate("/images");
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao remover imagem.");
        setDeleting(false);
        setConfirmDelete(false);
      });
  }

  return (
    <div>
      <div className="section-header clearfix">
        <div className="section-header-left">
          <h1 className="section-title">{currentImg.imageRef}</h1>
          <p className="section-desc">
            {currentImg.description || "Sem descrição informada."}
          </p>
        </div>

        <div className="section-header-right">
          <div className="ws-actions-inline">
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
            {currentImg.source === "dockerfile" ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={building}
                onClick={handleBuild}
              >
                {building ? "Buildando..." : "Buildar Imagem"}
              </button>
            ) : null}
            <a
              href={"/images/" + currentImg.id + "/edit"}
              className="btn btn-secondary"
              onClick={function (e) {
                e.preventDefault();
                navigate("/images/" + currentImg.id + "/edit");
              }}
            >
              Editar
            </a>
            {currentImg.protected ? (
              <span
                className="img-protected-badge img-protected-badge-lg"
                title={
                  currentImg.protectedReason ||
                  "Esta imagem é protegida e não pode ser removida."
                }
              >
                Protegida
              </span>
            ) : confirmDelete ? (
              <button
                type="button"
                className="btn btn-danger"
                disabled={deleting}
                onClick={handleDelete}
              >
                {deleting
                  ? "Removendo..."
                  : currentImg.source === "imported"
                    ? "Confirmar Desvincular"
                    : "Confirmar Remoção"}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-danger-outline"
                onClick={function () {
                  setConfirmDelete(true);
                }}
              >
                {currentImg.source === "imported" ? "Desvincular" : "Remover"}
              </button>
            )}
          </div>
        </div>
      </div>

      {error ? (
        <div className="alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {infoMessage ? (
        <div className="alert-success" role="status">
          {infoMessage}
        </div>
      ) : null}

      <div className="row clearfix">
        <div className="col-2">
          <div className="panel-card">
            <div className="module-header clearfix">
              <h2 className="module-title">Registro no Painel</h2>
              <span className="module-badge">{sourceLabel(currentImg.source)}</span>
            </div>

            <div className="ws-detail-row clearfix">
              <span className="ws-detail-key">ID (LMDB)</span>
              <code className="ws-detail-val ws-code">{currentImg.id}</code>
            </div>

            <div className="ws-detail-row clearfix">
              <span className="ws-detail-key">Referência</span>
              <code className="ws-detail-val ws-code">{currentImg.imageRef}</code>
            </div>

            <div className="ws-detail-row clearfix">
              <span className="ws-detail-key">Status do Build</span>
              <span className="ws-detail-val">
                {buildStatusLabel(currentImg.lastBuildStatus)}
              </span>
            </div>

            <div className="ws-detail-row clearfix">
              <span className="ws-detail-key">Último Build / Pull</span>
              <span className="ws-detail-val">
                {formatDateTime(currentImg.lastBuildAt)}
              </span>
            </div>

            <div className="ws-detail-row clearfix">
              <span className="ws-detail-key">Criado em</span>
              <span className="ws-detail-val">
                {formatDateTime(currentImg.createdAt)}
              </span>
            </div>
          </div>
        </div>

        <div className="col-2">
          <div className="panel-card">
            <div className="module-header clearfix">
              <h2 className="module-title">Estado no Docker</h2>
              <span
                className={
                  currentImg.existsInDocker
                    ? "live-badge live-badge-online"
                    : "live-badge live-badge-warn"
                }
              >
                {currentImg.existsInDocker ? "Presente no Docker" : "Não buildada"}
              </span>
            </div>

            <div className="ws-detail-row clearfix">
              <span className="ws-detail-key">Docker Image ID</span>
              <code className="ws-detail-val ws-code">
                {currentImg.dockerImageId
                  ? currentImg.dockerImageId.replace("sha256:", "").slice(0, 16)
                  : "-"}
              </code>
            </div>

            <div className="ws-detail-row clearfix">
              <span className="ws-detail-key">Tamanho</span>
              <span className="ws-detail-val">{formatBytes(currentImg.sizeBytes)}</span>
            </div>

            <div className="ws-detail-row clearfix">
              <span className="ws-detail-key">OS / Arquitetura</span>
              <span className="ws-detail-val">
                {currentImg.dockerInfo
                  ? currentImg.dockerInfo.os + "/" + currentImg.dockerInfo.architecture
                  : "-"}
              </span>
            </div>

            <div className="ws-detail-row clearfix">
              <span className="ws-detail-key">Portas Expostas</span>
              <span className="ws-detail-val">
                {currentImg.dockerInfo && currentImg.dockerInfo.exposedPorts.length > 0
                  ? currentImg.dockerInfo.exposedPorts.join(", ")
                  : "-"}
              </span>
            </div>

            <div className="ws-detail-row clearfix">
              <span className="ws-detail-key">CMD</span>
              <code className="ws-detail-val ws-code">
                {currentImg.dockerInfo && currentImg.dockerInfo.cmd.length > 0
                  ? currentImg.dockerInfo.cmd.join(" ")
                  : "-"}
              </code>
            </div>
          </div>
        </div>
      </div>

      {currentImg.source === "dockerfile" && currentImg.dockerfile ? (
        <div className="panel-card img-log-card">
          <div className="module-header clearfix">
            <h2 className="module-title">Dockerfile Salvo (db/images.lmdb)</h2>
          </div>
          <pre className="code-output">{currentImg.dockerfile}</pre>
        </div>
      ) : null}

      {currentImg.lastBuildLog ? (
        <div className="panel-card img-log-card">
          <div className="module-header clearfix">
            <h2 className="module-title">Log do Último Build / Operação</h2>
          </div>
          <pre className="code-output">{currentImg.lastBuildLog}</pre>
        </div>
      ) : null}
    </div>
  );
}

export default (
  <Page
    url="/images/:id"
    route={async (params) => {
      var initialImage: ImageDetails | null = null;
      var initialError: string | null = null;

      try {
        var res = await api.get<ApiEnvelope<ImageDetails>>("/images/" + params.id);
        if (res && res.data) {
          initialImage = res.data;
        }
      } catch (err: any) {
        if (!isAbortError(err)) {
          initialError =
            err && err.message ? err.message : "Erro ao carregar imagem.";
        }
      }

      return function ImageViewPage() {
        return (
          <ImageDetailView
            initialImage={initialImage}
            initialError={initialError}
          />
        );
      };
    }}
  />
);
