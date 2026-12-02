import React, { useState } from "react";
import { api, isAbortError } from "../lib/api";

interface LoginPageProps {
  initialError?: string | null;
}

interface LoginResponse {
  ok: boolean;
  user?: string;
  error?: string;
}

export function LoginPage({ initialError }: LoginPageProps) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(initialError || null);
  const [submitting, setSubmitting] = useState(false);

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!username.trim() || !password) {
      setError("Preencha usuário e senha para entrar.");
      return;
    }

    setSubmitting(true);
    setError(null);

    api
      .post<LoginResponse>(
        "/auth/login",
        {
          username: username.trim(),
          password: password,
        },
        { redirectOnUnauthorized: false }
      )
      .then(function (result) {
        if (result && result.ok) {
          window.location.href = "/";
          return;
        }
        setError(
          result && typeof result.error === "string"
            ? result.error
            : "Usuário ou senha inválidos."
        );
        setSubmitting(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        var message =
          err && typeof err.message === "string"
            ? err.message
            : "Usuário ou senha inválidos.";
        setError(message);
        setSubmitting(false);
      });
  }

  return (
    <div className="login-wrapper">
      <div className="login-cell">
        <div className="login-card">
          <div className="login-header">
            <span className="login-badge">Starlight</span>
            <h1 className="login-title">Acesso ao Painel</h1>
            <p className="login-subtitle">
              Autentique-se com as credenciais configuradas em <code>conf/panel.json</code>
            </p>
          </div>

          {error ? (
            <div className="alert-error" role="alert">
              {error}
            </div>
          ) : null}

          <form method="post" action="/login" onSubmit={handleSubmit}>
            <div className="form-group">
              <label className="form-label" htmlFor="panel-user">
                Usuário
              </label>
              <input
                id="panel-user"
                name="username"
                type="text"
                className="form-input"
                autoComplete="username"
                value={username}
                onChange={function (e) {
                  setUsername(e.target.value);
                }}
                disabled={submitting}
                autoFocus
              />
            </div>

            <div className="form-group">
              <label className="form-label" htmlFor="panel-pass">
                Senha
              </label>
              <input
                id="panel-pass"
                name="password"
                type="password"
                className="form-input"
                autoComplete="current-password"
                value={password}
                onChange={function (e) {
                  setPassword(e.target.value);
                }}
                disabled={submitting}
              />
            </div>

            <button
              type="submit"
              className="btn btn-primary btn-block"
              disabled={submitting}
            >
              {submitting ? "Entrando..." : "Entrar"}
            </button>
          </form>

          <div className="login-footer">Powered by RyanPhpJs</div>
        </div>
      </div>
    </div>
  );
}
