import React, { useState } from "react";
import { api, isAbortError } from "../../lib/api";
import { navigate, Page } from "../../lib/page";
import {
  buildStatusLabel,
  formatBytes,
  formatDateTime,
  sourceLabel,
  type ApiEnvelope,
  type ImageListItem,
  type ImageRecord,
} from "./types";

interface ImageListViewProps {
  initialItems: ImageListItem[];
  initialError: string | null;
}

function ImageListView(props: ImageListViewProps) {
  const [items, setItems] = useState<ImageListItem[]>(props.initialItems);
  const [error, setError] = useState<string | null>(props.initialError);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [buildingId, setBuildingId] = useState<string | null>(null);

  function go(path: string, event?: React.MouseEvent<HTMLAnchorElement>) {
    if (event) event.preventDefault();
    navigate(path);
  }

  function handleBuild(img: ImageListItem) {
    setBuildingId(img.id);
    setError(null);
    setInfoMessage(null);

    api
      .post<ApiEnvelope<ImageRecord>>("/images/" + img.id + "/build")
      .then(function (res) {
        if (res && res.data) {
          var updated = res.data;
          setItems(function (prev) {
            return prev.map(function (item) {
              if (item.id !== img.id) return item;
              return {
                ...item,
                ...updated,
                existsInDocker: true,
                dockerImageId: updated.lastBuildImageId,
              };
            });
          });
          setInfoMessage("Build de " + img.imageRef + " concluído com sucesso.");
        }
        setBuildingId(null);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao buildar imagem.");
        setBuildingId(null);
      });
  }

  function handleDelete(img: ImageListItem) {
    setDeletingId(img.id);
    setError(null);
    setInfoMessage(null);

    api
      .delete<ApiEnvelope<{ id: string; deleted: boolean; removedFromDocker: boolean }>>(
        "/images/" + img.id
      )
      .then(function (res) {
        setItems(function (prev) {
          return prev.filter(function (item) {
            return item.id !== img.id;
          });
        });
        setConfirmId(null);
        setDeletingId(null);
        if (img.source === "imported") {
          setInfoMessage(
            "Imagem " +
              img.imageRef +
              " desvinculada do painel (imagem local do Docker preservada)."
          );
        } else if (res && res.data && res.data.removedFromDocker) {
          setInfoMessage("Imagem " + img.imageRef + " removida do painel e do Docker.");
        } else {
          setInfoMessage("Imagem " + img.imageRef + " removida do painel.");
        }
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao remover imagem.");
        setDeletingId(null);
      });
  }

  return (
    <div>
      <div className="section-header clearfix">
        <div className="section-header-left">
          <h1 className="section-title">Images Manager</h1>
          <p className="section-desc">
            Gerencie imagens criadas via Dockerfile, baixadas do Docker Hub ou importadas do host.
          </p>
        </div>
        <div className="section-header-right">
          <div className="ws-actions-inline">
            <a
              href="/images/import"
              className="btn btn-secondary"
              onClick={function (e) {
                go("/images/import", e);
              }}
            >
              Importar
            </a>
            <a
              href="/images/pull"
              className="btn btn-secondary"
              onClick={function (e) {
                go("/images/pull", e);
              }}
            >
              Baixar do Docker Hub
            </a>
            <a
              href="/images/new"
              className="btn btn-primary"
              onClick={function (e) {
                go("/images/new", e);
              }}
            >
              + Nova (Dockerfile)
            </a>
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

      {items.length === 0 ? (
        <div className="panel-card ws-empty">
          <h2 className="ws-empty-title">Nenhuma imagem gerenciada pelo painel</h2>
          <p className="module-desc">
            Crie uma imagem customizada com Dockerfile, baixe uma do Docker Hub ou importe uma imagem já baixada no servidor.
          </p>
          <div className="module-actions ws-actions-inline">
            <a
              href="/images/new"
              className="btn btn-primary"
              onClick={function (e) {
                go("/images/new", e);
              }}
            >
              Criar com Dockerfile
            </a>
            <a
              href="/images/pull"
              className="btn btn-secondary"
              onClick={function (e) {
                go("/images/pull", e);
              }}
            >
              Baixar do Docker Hub
            </a>
            <a
              href="/images/import"
              className="btn btn-secondary"
              onClick={function (e) {
                go("/images/import", e);
              }}
            >
              Importar Local
            </a>
          </div>
        </div>
      ) : (
        <div className="panel-card stats-table-card">
          <div className="table-scroll">
            <table className="stats-table">
              <thead>
                <tr>
                  <th>Imagem</th>
                  <th>Origem</th>
                  <th>Status</th>
                  <th>Tamanho</th>
                  <th>Atualizada em</th>
                  <th className="ws-col-actions">Ações</th>
                </tr>
              </thead>
              <tbody>
                {items.map(function (img) {
                  var isDeleting = deletingId === img.id;
                  var isConfirming = confirmId === img.id;
                  var isBuilding = buildingId === img.id;
                  var sourceClass =
                    img.source === "dockerfile"
                      ? "img-source-badge img-source-df"
                      : img.source === "pull"
                        ? "img-source-badge img-source-pull"
                        : "img-source-badge img-source-import";

                  return (
                    <tr key={img.id}>
                      <td>
                        <a
                          href={"/images/" + img.id}
                          className="ws-link-name"
                          onClick={function (e) {
                            go("/images/" + img.id, e);
                          }}
                        >
                          {img.imageRef}
                        </a>
                        {img.description ? (
                          <div className="ws-desc-inline">{img.description}</div>
                        ) : null}
                      </td>
                      <td>
                        <span className={sourceClass}>{sourceLabel(img.source)}</span>
                      </td>
                      <td>
                        <span
                          className={
                            img.existsInDocker
                              ? "live-badge live-badge-online"
                              : "live-badge live-badge-warn"
                          }
                        >
                          {img.existsInDocker
                            ? "Pronta"
                            : buildStatusLabel(img.lastBuildStatus)}
                        </span>
                      </td>
                      <td>{formatBytes(img.sizeBytes)}</td>
                      <td>{formatDateTime(img.updatedAt)}</td>
                      <td className="ws-col-actions">
                        {isConfirming ? (
                          <div className="ws-actions-inline">
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              disabled={isDeleting}
                              onClick={function () {
                                handleDelete(img);
                              }}
                            >
                              {isDeleting
                                ? "Removendo..."
                                : img.source === "imported"
                                  ? "Confirmar Desvincular"
                                  : "Confirmar"}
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
                              href={"/images/" + img.id}
                              className="btn btn-secondary btn-sm"
                              onClick={function (e) {
                                go("/images/" + img.id, e);
                              }}
                            >
                              Ver
                            </a>
                            {img.source === "dockerfile" ? (
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                disabled={isBuilding}
                                onClick={function () {
                                  handleBuild(img);
                                }}
                              >
                                {isBuilding ? "Buildando..." : "Buildar"}
                              </button>
                            ) : null}
                            <a
                              href={"/images/" + img.id + "/edit"}
                              className="btn btn-secondary btn-sm"
                              onClick={function (e) {
                                go("/images/" + img.id + "/edit", e);
                              }}
                            >
                              Editar
                            </a>
                            {img.protected ? (
                              <span
                                className="img-protected-badge"
                                title={
                                  img.protectedReason ||
                                  "Esta imagem é protegida e não pode ser removida."
                                }
                              >
                                Protegida
                              </span>
                            ) : (
                              <button
                                type="button"
                                className="btn btn-danger-outline btn-sm"
                                onClick={function () {
                                  setConfirmId(img.id);
                                }}
                              >
                                {img.source === "imported" ? "Desvincular" : "Remover"}
                              </button>
                            )}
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
    url="/images"
    route={async () => {
      var initialItems: ImageListItem[] = [];
      var initialError: string | null = null;

      try {
        var res = await api.get<ApiEnvelope<ImageListItem[]>>("/images");
        if (res && Array.isArray(res.data)) {
          initialItems = res.data;
        }
      } catch (err: any) {
        if (!isAbortError(err)) {
          initialError =
            err && err.message ? err.message : "Erro ao carregar imagens.";
        }
      }

      return function ImagesListPage() {
        return (
          <ImageListView initialItems={initialItems} initialError={initialError} />
        );
      };
    }}
  />
);
