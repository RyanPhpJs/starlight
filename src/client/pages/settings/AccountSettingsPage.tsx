import React, { useState } from "react";
import { api, isAbortError } from "../../lib/api";
import { Page } from "../../lib/page";
import type { ApiEnvelope } from "../workspaces/types";
import { SettingsModuleHeader } from "./types";

function AccountSettingsView(props: {
  initialUsername: string;
  initialError: string | null;
}) {
  const [currentUsername, setCurrentUsername] = useState(props.initialUsername);
  const [newUsername, setNewUsername] = useState(props.initialUsername);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(props.initialError);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setInfoMsg(null);

    if (!currentPassword) {
      setError("Informe a senha atual para confirmar a alteração.");
      return;
    }

    if (newPassword && newPassword !== confirmPassword) {
      setError("A confirmação da nova senha não confere.");
      return;
    }

    if (newPassword && newPassword.length < 8) {
      setError("A nova senha deve ter no mínimo 8 caracteres.");
      return;
    }

    setBusy(true);
    api
      .put<
        ApiEnvelope<{
          username: string;
          usernameChanged: boolean;
          passwordChanged: boolean;
        }>
      >("/settings/account", {
        currentPassword: currentPassword,
        newUsername: newUsername.trim() || undefined,
        newPassword: newPassword || undefined,
      })
      .then(function (res) {
        if (res && res.data) {
          setCurrentUsername(res.data.username);
          setNewUsername(res.data.username);
          setCurrentPassword("");
          setNewPassword("");
          setConfirmPassword("");

          try {
            window.dispatchEvent(
              new CustomEvent("starlight:user-updated", {
                detail: { username: res.data.username },
              })
            );
          } catch {
            // ignore
          }

          var changes: string[] = [];
          if (res.data.usernameChanged) changes.push("username");
          if (res.data.passwordChanged) changes.push("senha");
          setInfoMsg(
            changes.length > 0
              ? "Credenciais atualizadas com sucesso (" +
                  changes.join(" e ") +
                  ")." +
                  (res.data.passwordChanged
                    ? " Todas as outras sessões ativas foram encerradas."
                    : " As alterações já estão em vigor.")
              : "Nenhuma alteração detectada nas credenciais."
          );
        }
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        setError(err && err.message ? err.message : "Erro ao atualizar credenciais.");
      })
      .then(function () {
        setBusy(false);
      });
  }

  return (
    <div>
      <SettingsModuleHeader
        title="Conta & Segurança do Painel"
        subtitle="Altere o usuário e a senha de acesso administrativo salvos em conf/panel.json."
      />

      {error ? (
        <div className="alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {infoMsg ? (
        <div className="alert-success" role="status">
          {infoMsg}
        </div>
      ) : null}

      <div className="panel-card">
        <div className="module-header clearfix">
          <div className="dbm-head-left">
            <h2 className="module-title">Credenciais de Login</h2>
          </div>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="row clearfix">
            <div className="col-2">
              <div className="form-group">
                <label className="form-label">Novo Username</label>
                <input
                  type="text"
                  className="form-input"
                  value={newUsername}
                  onChange={function (e) {
                    setNewUsername(e.target.value);
                  }}
                  required
                  minLength={2}
                  maxLength={64}
                  disabled={busy}
                />
              </div>
            </div>

            <div className="col-2">
              <div className="form-group">
                <label className="form-label">Senha Atual (obrigatória)</label>
                <input
                  type="password"
                  className="form-input"
                  placeholder="Digite sua senha atual..."
                  value={currentPassword}
                  onChange={function (e) {
                    setCurrentPassword(e.target.value);
                  }}
                  required
                  disabled={busy}
                />
              </div>
            </div>
          </div>

          <div className="row clearfix">
            <div className="col-2">
              <div className="form-group">
                <label className="form-label">
                  Nova Senha (deixe em branco para manter a atual)
                </label>
                <input
                  type="password"
                  className="form-input"
                  placeholder="Mínimo 8 caracteres"
                  value={newPassword}
                  onChange={function (e) {
                    setNewPassword(e.target.value);
                  }}
                  minLength={8}
                  maxLength={128}
                  disabled={busy}
                />
              </div>
            </div>

            <div className="col-2">
              <div className="form-group">
                <label className="form-label">Confirmar Nova Senha</label>
                <input
                  type="password"
                  className="form-input"
                  placeholder="Repita a nova senha"
                  value={confirmPassword}
                  onChange={function (e) {
                    setConfirmPassword(e.target.value);
                  }}
                  disabled={busy || !newPassword}
                />
              </div>
            </div>
          </div>

          <div className="ws-actions-inline">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? "Salvando..." : "Atualizar Credenciais"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default (
  <Page
    url="/settings/account"
    route={async () => {
      var username = "admin";
      var error: string | null = null;
      try {
        var res = await api.get<ApiEnvelope<{ username: string }>>("/settings/account");
        if (res && res.data && res.data.username) username = res.data.username;
      } catch (err: any) {
        if (!isAbortError(err)) {
          error = err && err.message ? err.message : "Erro ao carregar conta do painel.";
        }
      }

      return function AccountSettingsPage() {
        return <AccountSettingsView initialUsername={username} initialError={error} />;
      };
    }}
  />
);
