import React, { useState } from "react";
import { api, isAbortError } from "../../lib/api";
import { navigate, Page } from "../../lib/page";
import {
  formatBytes,
  formatDateTime,
  type ApiEnvelope,
  type ImageRecord,
  type ImportableDockerImage,
} from "./types";

interface ImageImportViewProps {
  initialItems: ImportableDockerImage[];
  initialError: string | null;
}

function ImageImportView(props: ImageImportViewProps) {
  const [items, setItems] = useState<ImportableDockerImage[]>(props.initialItems);
  const [filter, setFilter] = useState("");
  const [selectedRef, setSelectedRef] = useState<string>(
    props.initialItems.length > 0 ? props.initialItems[0].imageRef : ""
  );
  const [description, setDescription] = useState("");
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(props.initialError);

  var lowerFilter = filter.trim().toLowerCase();
  var filteredItems = items.filter(function (item) {
    if (!lowerFilter) return true;
    return (
      item.imageRef.toLowerCase().indexOf(lowerFilter) !== -1 ||
      item.dockerImageId.toLowerCase().indexOf(lowerFilter) !== -1
    );
  });

  function handleImport(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedRef) {
      setError("Selecione uma imagem local para importar.");
      return;
    }

    setImporting(true);
    setError(null);

    api
      .post<ApiEnvelope<ImageRecord>>("/images/importable", {
        imageRef: selectedRef,
        description: description.trim(),
      })
      .then(function (res) {
        if (res && res.data && res.data.id) {
          navigate("/images/" + res.data.id);
          return;
        }
        setItems(function (prev) {
          return prev.filter(function (i) {
            return i.imageRef !== selectedRef;
          });
        });
        navigate("/images");
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao importar imagem.");
        setImporting(false);
      });
  }

  return (
    <div>
      <div className="section-header clearfix">
        <div className="section-header-left">
          <h1 className="section-title">Importar Imagem Existente</h1>
          <p className="section-desc">
            Selecione uma imagem já baixada no Docker do servidor que não foi criada pelo painel.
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

      {items.length === 0 ? (
        <div className="panel-card ws-empty">
          <h2 className="ws-empty-title">Nenhuma imagem disponível para importação</h2>
          <p className="module-desc">
            Todas as imagens locais do Docker já estão gerenciadas pelo painel ou não há imagens baixadas no host.
          </p>
          <div className="module-actions">
            <a
              href="/images/pull"
              className="btn btn-primary"
              onClick={function (e) {
                e.preventDefault();
                navigate("/images/pull");
              }}
            >
              Baixar do Docker Hub
            </a>
          </div>
        </div>
      ) : (
        <div className="panel-card">
          <form onSubmit={handleImport}>
            <div className="row clearfix">
              <div className="col-2">
                <div className="form-group">
                  <label className="form-label" htmlFor="import-filter">
                    Filtrar imagens locais
                  </label>
                  <input
                    id="import-filter"
                    type="text"
                    className="form-input"
                    placeholder="Buscar por nome ou tag..."
                    value={filter}
                    onChange={function (e) {
                      setFilter(e.target.value);
                    }}
                  />
                </div>
              </div>

              <div className="col-2">
                <div className="form-group">
                  <label className="form-label" htmlFor="import-desc">
                    Descrição no painel (opcional)
                  </label>
                  <input
                    id="import-desc"
                    type="text"
                    className="form-input"
                    placeholder="Ex.: Imagem base do host"
                    maxLength={500}
                    value={description}
                    onChange={function (e) {
                      setDescription(e.target.value);
                    }}
                    disabled={importing}
                  />
                </div>
              </div>
            </div>

            <div className="table-scroll">
              <table className="stats-table">
                <thead>
                  <tr>
                    <th>Selecionar</th>
                    <th>Imagem</th>
                    <th>Docker ID</th>
                    <th>Tamanho</th>
                    <th>Criada em</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredItems.map(function (img) {
                    var isSelected = selectedRef === img.imageRef;
                    return (
                      <tr
                        key={img.imageRef}
                        className={isSelected ? "img-row-selected" : ""}
                        onClick={function () {
                          setSelectedRef(img.imageRef);
                        }}
                      >
                        <td>
                          <input
                            type="radio"
                            name="importImageRef"
                            checked={isSelected}
                            onChange={function () {
                              setSelectedRef(img.imageRef);
                            }}
                          />
                        </td>
                        <td>
                          <strong>{img.imageRef}</strong>
                        </td>
                        <td>
                          <code className="ws-code">
                            {img.dockerImageId.replace("sha256:", "").slice(0, 12)}
                          </code>
                        </td>
                        <td>{formatBytes(img.sizeBytes)}</td>
                        <td>{formatDateTime(img.createdAt)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="ws-form-actions">
              <button
                type="submit"
                className="btn btn-primary"
                disabled={importing || !selectedRef}
              >
                {importing
                  ? "Importando..."
                  : "Importar Selecionada (" + (selectedRef || "-") + ")"}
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
      )}
    </div>
  );
}

export default (
  <Page
    url="/images/import"
    route={async () => {
      var initialItems: ImportableDockerImage[] = [];
      var initialError: string | null = null;

      try {
        var res = await api.get<ApiEnvelope<ImportableDockerImage[]>>(
          "/images/importable"
        );
        if (res && Array.isArray(res.data)) {
          initialItems = res.data;
        }
      } catch (err: any) {
        if (!isAbortError(err)) {
          initialError =
            err && err.message
              ? err.message
              : "Erro ao listar imagens locais do Docker.";
        }
      }

      return function ImageImportPage() {
        return (
          <ImageImportView
            initialItems={initialItems}
            initialError={initialError}
          />
        );
      };
    }}
  />
);
