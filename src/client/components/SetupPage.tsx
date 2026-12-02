import React, { useState } from "react";
import { api, isAbortError } from "../lib/api";

interface SetupPageProps {
  initialError?: string | null;
}

interface SetupResponse {
  ok: boolean;
  authenticated?: boolean;
  user?: string;
  error?: string;
}

function evaluatePasswordStrength(pass: string): {
  level: "empty" | "weak" | "medium" | "strong";
  label: string;
  percent: number;
} {
  if (!pass) {
    return { level: "empty", label: "", percent: 0 };
  }
  var score = 0;
  if (pass.length >= 6) score += 1;
  if (pass.length >= 10) score += 1;
  if (/[a-z]/.test(pass) && /[A-Z]/.test(pass)) score += 1;
  if (/\d/.test(pass)) score += 1;
  if (/[^a-zA-Z0-9]/.test(pass)) score += 1;

  if (pass.length < 6 || score <= 1) {
    return { level: "weak", label: "Fraca", percent: 33 };
  }
  if (score <= 3) {
    return { level: "medium", label: "Média", percent: 66 };
  }
  return { level: "strong", label: "Forte", percent: 100 };
}

export function SetupPage({ initialError }: SetupPageProps) {
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(initialError || null);
  const [submitting, setSubmitting] = useState(false);

  var strength = evaluatePasswordStrength(password);

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    var cleanUser = username.trim();

    if (cleanUser.length < 2 || cleanUser.length > 64) {
      setError("O usuário deve ter entre 2 e 64 caracteres.");
      return;
    }
    if (/[\s\r\n\t]/.test(cleanUser)) {
      setError("O usuário não pode conter espaços.");
      return;
    }
    if (password.length < 4 || password.length > 128) {
      setError("A senha deve ter entre 4 e 128 caracteres.");
      return;
    }
    if (password !== confirmPassword) {
      setError("A confirmação de senha não confere.");
      return;
    }

    setSubmitting(true);
    setError(null);

    api
      .post<SetupResponse>(
        "/auth/setup",
        {
          username: cleanUser,
          password: password,
          confirmPassword: confirmPassword,
        },
        { redirectOnUnauthorized: false }
      )
      .then(function (result) {
        if (result && result.ok) {
          window.location.href = result.authenticated ? "/" : "/login";
          return;
        }
        setError(
          result && typeof result.error === "string"
            ? result.error
            : "Não foi possível concluir a instalação."
        );
        setSubmitting(false);
      })
      .catch(function (err) {
        if (isAbortError(err)) return;
        var message =
          err && typeof err.message === "string"
            ? err.message
            : "Erro ao configurar o painel.";
        setError(message);
        setSubmitting(false);
      });
  }

  return (
    <div className="login-wrapper">
      <div className="login-cell">
        <div className="login-card setup-card">
          <div className="login-header">
            <span className="login-badge">Starlight · Instalação</span>
            <h1 className="login-title">Configuração Inicial do Painel</h1>
            <p className="login-subtitle">
              Defina o usuário administrador e a senha de acesso para concluir a instalação.
            </p>
          </div>

          <div className="setup-steps-bar">
            <span className="setup-step-pill setup-step-active">1. Conta Admin</span>
            <span className="setup-step-sep">›</span>
            <span className="setup-step-pill">2. Acesso ao Painel</span>
          </div>

          {error ? (
            <div className="alert-error" role="alert">
              {error}
            </div>
          ) : null}

          <form method="post" action="/setup" onSubmit={handleSubmit}>
            <div className="form-group">
              <label className="form-label" htmlFor="setup-user">
                Usuário Administrador (Username)
              </label>
              <input
                id="setup-user"
                name="username"
                type="text"
                className="form-input"
                autoComplete="username"
                placeholder="Ex.: admin"
                value={username}
                onChange={function (e) {
                  setUsername(e.target.value);
                }}
                disabled={submitting}
                required
                minLength={2}
                maxLength={64}
                autoFocus
              />
            </div>

            <div className="form-group">
              <label className="form-label clearfix" htmlFor="setup-pass">
                <span>Senha de Acesso</span>
                <button
                  type="button"
                  className="setup-toggle-pass"
                  onClick={function () {
                    setShowPassword(!showPassword);
                  }}
                >
                  {showPassword ? "Ocultar" : "Mostrar"}
                </button>
              </label>
              <input
                id="setup-pass"
                name="password"
                type={showPassword ? "text" : "password"}
                className="form-input"
                autoComplete="new-password"
                placeholder="Mínimo 4 caracteres (recomendado 10+)"
                value={password}
                onChange={function (e) {
                  setPassword(e.target.value);
                }}
                disabled={submitting}
                required
                minLength={4}
                maxLength={128}
              />

              {strength.level !== "empty" ? (
                <div className="setup-strength-wrap">
                  <div className="setup-strength-track">
                    <div
                      className={"setup-strength-fill setup-strength-" + strength.level}
                      style={{ width: strength.percent + "%" }}
                    />
                  </div>
                  <span className={"setup-strength-text setup-strength-text-" + strength.level}>
                    Força da senha: {strength.label}
                  </span>
                </div>
              ) : null}
            </div>

            <div className="form-group">
              <label className="form-label" htmlFor="setup-confirm">
                Confirmar Senha
              </label>
              <input
                id="setup-confirm"
                name="confirmPassword"
                type={showPassword ? "text" : "password"}
                className="form-input"
                autoComplete="new-password"
                placeholder="Repita a senha escolhida"
                value={confirmPassword}
                onChange={function (e) {
                  setConfirmPassword(e.target.value);
                }}
                disabled={submitting}
                required
                minLength={4}
                maxLength={128}
              />
            </div>

            <div className="setup-security-note">
              Após concluir, esta tela de instalação será bloqueada automaticamente.
            </div>

            <button
              type="submit"
              className="btn btn-primary btn-block"
              disabled={submitting}
            >
              {submitting ? "Criptografando e instalando..." : "Concluir Instalação e Entrar"}
            </button>
          </form>

          <div className="login-footer">Starlight VPS Panel · First-Run Setup</div>
        </div>
      </div>
    </div>
  );
}
