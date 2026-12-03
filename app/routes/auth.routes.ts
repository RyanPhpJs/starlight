import express, { Router, type Request, type Response } from "express";
import {
  applyLoginFakeTimer,
  consumeLoginRateLimit,
  formatRetryAfterPtBr,
  hashPasswordArgon2,
  isAuthenticated,
  resetLoginRateLimit,
  verifyCredentials,
} from "../../src/sys/auth";
import {
  isPanelSetupRequired,
  renderBaseView,
  savePanelCredentials,
} from "../../src/sys/config";

function extractCredentials(body: unknown): {
  username: string;
  password: string;
  confirmPassword?: string;
} {
  if (!body || typeof body !== "object") {
    return { username: "", password: "" };
  }
  const record = body as Record<string, unknown>;
  const rawUser = record.username ?? record.PANEL_USER ?? "";
  const rawPass = record.password ?? record.PANEL_PASS ?? "";
  const rawConfirm = record.confirmPassword;
  return {
    username: typeof rawUser === "string" ? rawUser.trim() : "",
    password: typeof rawPass === "string" ? rawPass : "",
    confirmPassword: typeof rawConfirm === "string" ? rawConfirm : undefined,
  };
}

function validateSetupInput(input: {
  username: string;
  password: string;
  confirmPassword?: string;
}): string | null {
  if (!input.username || input.username.length < 2 || input.username.length > 64) {
    return "O username deve ter entre 2 e 64 caracteres.";
  }
  if (/[\s\r\n\t]/.test(input.username)) {
    return "O username não pode conter espaços.";
  }
  if (!input.password || input.password.length < 8 || input.password.length > 128) {
    return "A senha deve ter entre 8 e 128 caracteres.";
  }
  if (input.confirmPassword !== undefined && input.password !== input.confirmPassword) {
    return "A confirmação de senha não confere.";
  }
  return null;
}

export function createAuthRouter(): Router {
  const router = Router();
  const parseAuthJson = express.json({ limit: "64kb" });
  const parseAuthForm = express.urlencoded({ extended: false, limit: "64kb" });

  // =============================
  // PRIMEIRA EXECUÇÃO / INSTALAÇÃO (/setup)
  // =============================

  router.get("/api/auth/setup-status", (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      setupRequired: isPanelSetupRequired(),
    });
  });

  router.get("/setup", (req: Request, res: Response) => {
    if (!isPanelSetupRequired()) {
      res.redirect(isAuthenticated(req) ? "/" : "/login");
      return;
    }

    const errorParam =
      typeof req.query.error === "string" && req.query.error.trim()
        ? req.query.error.trim().slice(0, 200)
        : null;

    const html = renderBaseView("Instalação Inicial - Starlight Panel", {
      page: "setup",
      authenticated: false,
      user: null,
      error: errorParam,
    });

    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(html);
  });

  router.post("/setup", parseAuthForm, parseAuthJson, async (req: Request, res: Response) => {
    if (!isPanelSetupRequired()) {
      res.redirect("/login");
      return;
    }

    const creds = extractCredentials(req.body);
    const validationErr = validateSetupInput(creds);
    if (validationErr) {
      res.redirect("/setup?error=" + encodeURIComponent(validationErr));
      return;
    }

    try {
      const hashedPass = await hashPasswordArgon2(creds.password);
      savePanelCredentials(creds.username, hashedPass);
    } catch (err) {
      console.error("[setup] Falha ao salvar credenciais iniciais:", err);
      res.redirect(
        "/setup?error=" + encodeURIComponent("Erro ao salvar configuração em conf/panel.json.")
      );
      return;
    }

    req.session.regenerate((regenErr) => {
      if (regenErr) {
        res.redirect("/login");
        return;
      }
      req.session.authenticated = true;
      req.session.user = creds.username;
      req.session.save(() => {
        res.redirect("/");
      });
    });
  });

  router.post("/api/auth/setup", parseAuthJson, parseAuthForm, async (req: Request, res: Response) => {
    if (!isPanelSetupRequired()) {
      res.status(403).json({
        ok: false,
        error: "O painel já foi configurado. Faça login normalmente.",
      });
      return;
    }

    const creds = extractCredentials(req.body);
    const validationErr = validateSetupInput(creds);
    if (validationErr) {
      res.status(400).json({
        ok: false,
        error: validationErr,
      });
      return;
    }

    try {
      const hashedPass = await hashPasswordArgon2(creds.password);
      savePanelCredentials(creds.username, hashedPass);
    } catch (err) {
      console.error("[setup] Falha ao salvar credenciais iniciais:", err);
      res.status(500).json({
        ok: false,
        error: "Erro interno ao gravar credenciais em conf/panel.json.",
      });
      return;
    }

    req.session.regenerate((regenErr) => {
      if (regenErr) {
        console.error("[setup] Erro ao regenerar sessão:", regenErr);
        res.status(201).json({
          ok: true,
          authenticated: false,
          user: creds.username,
        });
        return;
      }

      req.session.authenticated = true;
      req.session.user = creds.username;
      req.session.save((saveErr) => {
        if (saveErr) {
          console.error("[setup] Erro ao salvar sessão:", saveErr);
          res.status(201).json({
            ok: true,
            authenticated: false,
            user: creds.username,
          });
          return;
        }

        res.status(201).json({
          ok: true,
          authenticated: true,
          user: creds.username,
        });
      });
    });
  });

  // =============================
  // LOGIN & SESSÃO
  // =============================

  router.get("/login", (req: Request, res: Response) => {
    if (isPanelSetupRequired()) {
      res.redirect("/setup");
      return;
    }

    if (isAuthenticated(req)) {
      res.redirect("/");
      return;
    }

    let errorParam: string | null = null;
    if (req.query.error === "1") {
      errorParam = "Usuário ou senha inválidos.";
    } else if (req.query.error === "ratelimit") {
      const retrySec = Number(req.query.retry) || 300;
      errorParam = `Muitas tentativas de login. Aguarde ${formatRetryAfterPtBr(
        retrySec
      )} antes de tentar novamente.`;
    }

    const html = renderBaseView("Login - VPS Panel", {
      page: "login",
      authenticated: false,
      user: null,
      error: errorParam,
    });

    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(html);
  });

  router.post("/login", parseAuthForm, parseAuthJson, async (req: Request, res: Response) => {
    if (isPanelSetupRequired()) {
      res.redirect("/setup");
      return;
    }

    const startedAt = performance.now();
    const rate = consumeLoginRateLimit(req);

    if (!rate.allowed) {
      res.setHeader("Retry-After", String(rate.retryAfterSeconds));
      res.redirect(`/login?error=ratelimit&retry=${rate.retryAfterSeconds}`);
      return;
    }

    const { username, password } = extractCredentials(req.body);

    let valid = false;
    try {
      valid = Boolean(username && password && (await verifyCredentials(username, password)));
    } catch (err) {
      console.error("[auth] Falha ao ler conf/panel.json:", err);
      await applyLoginFakeTimer(startedAt);
      res.status(500).send("Erro de configuração em conf/panel.json.");
      return;
    }

    await applyLoginFakeTimer(startedAt);

    if (!valid) {
      res.redirect("/login?error=1");
      return;
    }

    resetLoginRateLimit(rate.ip);

    req.session.regenerate((regenErr) => {
      if (regenErr) {
        console.error("[auth] Erro ao regenerar sessão:", regenErr);
        res.status(500).send("Erro interno ao criar sessão.");
        return;
      }

      req.session.authenticated = true;
      req.session.user = username;
      req.session.save((saveErr) => {
        if (saveErr) {
          console.error("[auth] Erro ao salvar sessão:", saveErr);
          res.status(500).send("Erro interno ao salvar sessão.");
          return;
        }
        res.redirect("/");
      });
    });
  });

  router.post("/api/auth/login", parseAuthJson, parseAuthForm, async (req: Request, res: Response) => {
    if (isPanelSetupRequired()) {
      res.status(403).json({
        ok: false,
        setupRequired: true,
        error: "Configuração inicial pendente. Acesse /setup para definir usuário e senha.",
      });
      return;
    }

    const startedAt = performance.now();
    const rate = consumeLoginRateLimit(req);

    if (!rate.allowed) {
      res.setHeader("Retry-After", String(rate.retryAfterSeconds));
      res.status(429).json({
        ok: false,
        error: `Muitas tentativas de login. Aguarde ${formatRetryAfterPtBr(
          rate.retryAfterSeconds
        )} antes de tentar novamente.`,
        retryAfterSeconds: rate.retryAfterSeconds,
      });
      return;
    }

    const { username, password } = extractCredentials(req.body);

    if (!username || !password) {
      await applyLoginFakeTimer(startedAt);
      res.status(400).json({
        ok: false,
        error: "Informe usuário e senha.",
      });
      return;
    }

    let valid = false;
    try {
      valid = await verifyCredentials(username, password);
    } catch (err) {
      console.error("[auth] Falha ao ler conf/panel.json:", err);
      await applyLoginFakeTimer(startedAt);
      res.status(500).json({
        ok: false,
        error: "Erro ao carregar conf/panel.json no servidor.",
      });
      return;
    }

    await applyLoginFakeTimer(startedAt);

    if (!valid) {
      res.status(401).json({
        ok: false,
        error: "Usuário ou senha inválidos.",
      });
      return;
    }

    resetLoginRateLimit(rate.ip);

    req.session.regenerate((regenErr) => {
      if (regenErr) {
        console.error("[auth] Erro ao regenerar sessão:", regenErr);
        res.status(500).json({ ok: false, error: "Erro interno ao criar sessão." });
        return;
      }

      req.session.authenticated = true;
      req.session.user = username;
      req.session.save((saveErr) => {
        if (saveErr) {
          console.error("[auth] Erro ao salvar sessão:", saveErr);
          res.status(500).json({ ok: false, error: "Erro interno ao salvar sessão." });
          return;
        }

        res.json({
          ok: true,
          authenticated: true,
          user: username,
        });
      });
    });
  });

  router.get("/api/auth/session", (req: Request, res: Response) => {
    if (isPanelSetupRequired()) {
      res.status(401).json({
        authenticated: false,
        setupRequired: true,
        user: null,
      });
      return;
    }

    if (!isAuthenticated(req)) {
      res.status(401).json({
        authenticated: false,
        user: null,
      });
      return;
    }

    res.json({
      authenticated: true,
      user: req.session.user || null,
    });
  });

  router.post("/api/auth/logout", (req: Request, res: Response) => {
    req.session.destroy((err) => {
      res.clearCookie("starlight_sess_id");
      res.clearCookie("panel.sid");
      if (err) {
        console.error("[auth] Erro ao encerrar sessão:", err);
        res.status(500).json({ ok: false, error: "Não foi possível encerrar a sessão." });
        return;
      }
      res.json({ ok: true });
    });
  });

  router.get("/logout", (req: Request, res: Response) => {
    req.session.destroy(() => {
      res.clearCookie("starlight_sess_id");
      res.clearCookie("panel.sid");
      res.redirect(isPanelSetupRequired() ? "/setup" : "/login");
    });
  });

  return router;
}
