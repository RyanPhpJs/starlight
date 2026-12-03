import type { IncomingMessage } from "node:http";

export interface ValidateWsOriginOptions {
  /**
   * Deve ser `true` APENAS atrás de um proxy interno autenticado por token
   * (ex.: container `starlight-ide` recebendo upgrade do `ideProxy` do painel).
   * Nunca habilitar no listener público do painel.
   */
  trustForwardedHost?: boolean;
}

export interface WsOriginValidationResult {
  ok: boolean;
  reason?: string;
}

function defaultPortForProtocol(protocol: string): string {
  return protocol === "https:" ? "443" : "80";
}

function parseHostHeader(
  rawHost: string,
  protocol: string
): { hostname: string; port: string } | null {
  const trimmed = rawHost.trim();
  if (!trimmed || /[\s/\\@]/.test(trimmed)) return null;
  try {
    const parsed = new URL(`${protocol}//${trimmed}`);
    return {
      hostname: parsed.hostname.toLowerCase(),
      port: parsed.port || defaultPortForProtocol(protocol),
    };
  } catch {
    return null;
  }
}

/**
 * Valida estritamente o cabeçalho `Origin` em upgrades WebSocket contra CSWSH
 * (incluindo ataques vindos de apps hospedados em subdomínios do mesmo site,
 * portas distintas, downgrade HTTP ou origem `null`/ausente).
 */
export function validateWebSocketOrigin(
  req: IncomingMessage,
  options?: ValidateWsOriginOptions
): WsOriginValidationResult {
  const rawOrigin = req.headers.origin;
  const originStr = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;

  if (!originStr || !originStr.trim()) {
    return { ok: false, reason: "Cabeçalho Origin ausente." };
  }

  const trimmedOrigin = originStr.trim();
  if (trimmedOrigin.toLowerCase() === "null") {
    return { ok: false, reason: "Origem nula não permitida." };
  }

  let originUrl: URL;
  try {
    originUrl = new URL(trimmedOrigin);
  } catch {
    return { ok: false, reason: "Cabeçalho Origin inválido." };
  }

  if (originUrl.protocol !== "https:" && originUrl.protocol !== "http:") {
    return { ok: false, reason: "Esquema de Origin não permitido." };
  }

  const trustForwarded = Boolean(options?.trustForwardedHost);
  const rawFwdProto = trustForwarded ? req.headers["x-forwarded-proto"] : undefined;
  const fwdProto = (Array.isArray(rawFwdProto) ? rawFwdProto[0] : rawFwdProto || "")
    .split(",")[0]
    .trim()
    .toLowerCase();

  const isTlsSocket = Boolean((req.socket as any)?.encrypted);
  const expectedProtocol =
    fwdProto === "https"
      ? "https:"
      : fwdProto === "http"
        ? "http:"
        : isTlsSocket
          ? "https:"
          : "http:";

  if (originUrl.protocol !== expectedProtocol) {
    return { ok: false, reason: "Esquema de Origin divergente do servidor." };
  }

  const rawFwdHost = trustForwarded ? req.headers["x-forwarded-host"] : undefined;
  const rawHost =
    (Array.isArray(rawFwdHost) ? rawFwdHost[0] : rawFwdHost)?.split(",")[0]?.trim() ||
    (Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host) ||
    "";

  const expectedHost = parseHostHeader(rawHost, expectedProtocol);
  if (!expectedHost) {
    return { ok: false, reason: "Cabeçalho Host ausente ou inválido." };
  }

  const originHostname = originUrl.hostname.toLowerCase();
  const originPort = originUrl.port || defaultPortForProtocol(originUrl.protocol);

  if (originHostname !== expectedHost.hostname || originPort !== expectedHost.port) {
    return { ok: false, reason: "Origin não corresponde exatamente ao host do painel." };
  }

  return { ok: true };
}
