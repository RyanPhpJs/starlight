#!/usr/bin/env node
/**
 * Starlight Theia Modified Terminal Shell
 *
 * Executado pelo PTY integrado do Eclipse Theia (THEIA_SHELL / SHELL / defaultProfile).
 * Em vez de abrir um shell dentro do container do Theia, garante sob demanda a cópia do
 * container do serviço (`starlight_<wsId>_ide_<serviceId>`) e anexa um `docker exec`
 * interativo (com PTY + resize SIGWINCH + suporte a `-c <cmd>`) diretamente dentro dele.
 */
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import path from "node:path";

const DOCKER_SOCKET = process.env.DOCKER_SOCKET || "/var/run/docker.sock";
const KEEP_ALIVE_SCRIPT = "trap 'exit 0' TERM INT; while :; do sleep 3600 & wait $!; done";

function loadServiceSpec() {
  const raw = (process.env.IDE_SERVICE_SPEC_JSON || "").trim();
  if (!raw) {
    throw new Error("IDE_SERVICE_SPEC_JSON não definido no ambiente do Theia.");
  }
  const spec = JSON.parse(raw);
  if (!spec || !spec.id || !spec.workspaceId || !spec.image) {
    throw new Error("IDE_SERVICE_SPEC_JSON incompleto.");
  }
  return spec;
}

function ideShellContainerName(workspaceId, serviceId) {
  return `starlight_${workspaceId}_ide_${serviceId}`;
}

function computeConfigHash(spec, hostWorkDir) {
  const payload = {
    image: spec.image,
    workDir: hostWorkDir,
    containerWorkDir: spec.containerWorkDir || "/home/container",
    env: Array.isArray(spec.env) ? spec.env : [],
    networkName: spec.networkName || "",
    lspBinds: [],
  };
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

function dockerRequest(method, apiPath, bodyObj) {
  return new Promise((resolve, reject) => {
    const bodyStr = bodyObj !== undefined ? JSON.stringify(bodyObj) : null;
    const headers = { Host: "docker" };
    if (bodyStr !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(bodyStr, "utf8"));
    }

    const req = http.request(
      {
        socketPath: DOCKER_SOCKET,
        path: apiPath,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json = null;
          if (raw) {
            try {
              json = JSON.parse(raw);
            } catch {
              json = raw;
            }
          }
          resolve({ statusCode: res.statusCode || 500, data: json, raw });
        });
      }
    );

    req.on("error", reject);
    if (bodyStr !== null) {
      req.write(bodyStr, "utf8");
    }
    req.end();
  });
}

async function networkExists(networkName) {
  if (!networkName) return false;
  const res = await dockerRequest("GET", `/networks/${encodeURIComponent(networkName)}`);
  return res.statusCode === 200;
}

async function ensureServiceCopyContainer(spec, hostWorkDir) {
  const cName = ideShellContainerName(spec.workspaceId, spec.id);
  const containerWorkDir = spec.containerWorkDir || "/home/container";
  const expectedHash = computeConfigHash(spec, hostWorkDir);

  const inspectRes = await dockerRequest("GET", `/containers/${encodeURIComponent(cName)}/json`);
  if (inspectRes.statusCode === 200 && inspectRes.data) {
    const existing = inspectRes.data;
    const existingHash = existing?.Config?.Labels?.["starlight.ideConfigHash"] || "";
    if (existingHash === expectedHash) {
      if (!existing?.State?.Running) {
        const startRes = await dockerRequest(
          "POST",
          `/containers/${encodeURIComponent(cName)}/start`
        );
        if (startRes.statusCode !== 204 && startRes.statusCode !== 304) {
          throw new Error(
            `Falha ao iniciar container cópia ${cName}: HTTP ${startRes.statusCode} ${startRes.raw}`
          );
        }
      }
      return { containerName: cName, containerWorkDir };
    }

    await dockerRequest("DELETE", `/containers/${encodeURIComponent(cName)}?force=1`);
  }

  const envList = (Array.isArray(spec.env) ? spec.env : [])
    .filter((e) => e && e.key)
    .map((e) => `${e.key}=${e.value ?? ""}`);

  const hasNet = await networkExists(spec.networkName);

  const createBody = {
    Image: spec.image,
    Entrypoint: ["/bin/sh", "-c"],
    Cmd: [KEEP_ALIVE_SCRIPT],
    WorkingDir: containerWorkDir,
    Env: envList,
    Tty: false,
    OpenStdin: false,
    Labels: {
      "starlight.role": "ide-terminal",
      "starlight.workspace": spec.workspaceId,
      "starlight.service": spec.id,
      "starlight.ideConfigHash": expectedHash,
    },
    HostConfig: {
      Init: true,
      Binds: [`${hostWorkDir}:${containerWorkDir}`],
      RestartPolicy: { Name: "no" },
    },
  };

  if (hasNet) {
    createBody.NetworkingConfig = {
      EndpointsConfig: {
        [spec.networkName]: {},
      },
    };
  }

  const createRes = await dockerRequest(
    "POST",
    `/containers/create?name=${encodeURIComponent(cName)}`,
    createBody
  );

  if (createRes.statusCode !== 201) {
    // Trata corrida se outro terminal criou simultaneamente
    if (createRes.statusCode === 409) {
      await dockerRequest("POST", `/containers/${encodeURIComponent(cName)}/start`);
      return { containerName: cName, containerWorkDir };
    }
    throw new Error(
      `Falha ao criar container cópia do serviço (${spec.image}): HTTP ${createRes.statusCode} ${createRes.raw}`
    );
  }

  const startRes = await dockerRequest("POST", `/containers/${encodeURIComponent(cName)}/start`);
  if (startRes.statusCode !== 204 && startRes.statusCode !== 304) {
    throw new Error(
      `Falha ao iniciar container cópia ${cName}: HTTP ${startRes.statusCode} ${startRes.raw}`
    );
  }

  return { containerName: cName, containerWorkDir };
}

function parseShellInvocation(argv) {
  let commandStr = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-c" || arg === "-lc" || arg === "-ic" || arg === "-cl" || arg === "-ci") {
      if (i + 1 < argv.length) {
        commandStr = argv[i + 1];
      }
      break;
    }
  }
  if (commandStr !== null) {
    return ["/bin/sh", "-c", commandStr];
  }
  return [
    "/bin/sh",
    "-c",
    "if [ -x /bin/bash ]; then exec /bin/bash -i; elif command -v bash >/dev/null 2>&1; then exec bash -i; else exec /bin/sh -i; fi",
  ];
}

function resolveTargetWorkDir(containerWorkDir) {
  const cwd = process.cwd();
  const normRoot = path.posix.normalize(containerWorkDir || "/home/container").replace(/\/+$/, "");
  const normCwd = path.posix.normalize(cwd).replace(/\/+$/, "");
  if (normCwd === normRoot || normCwd.startsWith(normRoot + "/")) {
    return normCwd;
  }
  return normRoot;
}

function createDockerStreamDemuxer(onStdout, onStderr) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    while (buf.length >= 8) {
      const streamType = buf[0];
      const frameLen = buf.readUInt32BE(4);
      if (buf.length < 8 + frameLen) return;
      const payload = buf.subarray(8, 8 + frameLen);
      buf = buf.subarray(8 + frameLen);
      if (streamType === 2) {
        onStderr(payload);
      } else {
        onStdout(payload);
      }
    }
  };
}

function startHijackedExec(execId, isTty) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ Detach: false, Tty: isTty });
    const sock = net.connect(DOCKER_SOCKET, () => {
      const reqStr = [
        `POST /exec/${encodeURIComponent(execId)}/start HTTP/1.1`,
        "Host: docker",
        "Content-Type: application/json",
        `Content-Length: ${Buffer.byteLength(payload, "utf8")}`,
        "Connection: Upgrade",
        "Upgrade: tcp",
        "",
        "",
      ].join("\r\n");
      sock.write(reqStr, "ascii");
      sock.write(payload, "utf8");
    });

    let headerBuf = Buffer.alloc(0);
    let upgraded = false;

    const onData = (chunk) => {
      if (upgraded) return;
      headerBuf = headerBuf.length === 0 ? chunk : Buffer.concat([headerBuf, chunk]);
      const sepIdx = headerBuf.indexOf("\r\n\r\n");
      if (sepIdx === -1) return;

      upgraded = true;
      sock.off("data", onData);
      const headerText = headerBuf.subarray(0, sepIdx).toString("ascii");
      const firstLine = headerText.split("\r\n")[0] || "";
      if (!firstLine.includes("101") && !firstLine.includes("200")) {
        sock.destroy();
        reject(new Error(`Docker exec start falhou: ${firstLine}`));
        return;
      }

      const trailing = headerBuf.subarray(sepIdx + 4);
      resolve({ socket: sock, trailing });
    };

    sock.on("data", onData);
    sock.once("error", (err) => {
      if (!upgraded) reject(err);
    });
  });
}

async function resizeExec(execId) {
  const cols = Number(process.stdout.columns || process.env.COLUMNS || 80);
  const rows = Number(process.stdout.rows || process.env.LINES || 24);
  if (cols > 0 && rows > 0) {
    await dockerRequest(
      "POST",
      `/exec/${encodeURIComponent(execId)}/resize?h=${rows}&w=${cols}`
    ).catch(() => {});
  }
}

async function main() {
  const spec = loadServiceSpec();
  const hostWorkDir = (process.env.IDE_HOST_WORK_DIR || spec.workDir || "").trim();
  if (!hostWorkDir) {
    throw new Error("IDE_HOST_WORK_DIR não definido.");
  }

  const { containerName, containerWorkDir } = await ensureServiceCopyContainer(spec, hostWorkDir);
  const cmd = parseShellInvocation(process.argv.slice(2));
  const isTty = Boolean(process.stdout.isTTY && process.stdin.isTTY);
  const targetWorkDir = resolveTargetWorkDir(containerWorkDir);

  const execEnv = [
    `TERM=${process.env.TERM || "xterm-256color"}`,
    "COLORTERM=truecolor",
  ];
  if (process.stdout.columns) execEnv.push(`COLUMNS=${process.stdout.columns}`);
  if (process.stdout.rows) execEnv.push(`LINES=${process.stdout.rows}`);

  const createExecRes = await dockerRequest(
    "POST",
    `/containers/${encodeURIComponent(containerName)}/exec`,
    {
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: isTty,
      Cmd: cmd,
      WorkingDir: targetWorkDir,
      Env: execEnv,
    }
  );

  if (createExecRes.statusCode !== 201 || !createExecRes.data?.Id) {
    throw new Error(
      `Falha ao criar docker exec em ${containerName}: HTTP ${createExecRes.statusCode} ${createExecRes.raw}`
    );
  }

  const execId = createExecRes.data.Id;
  const { socket, trailing } = await startHijackedExec(execId, isTty);

  if (isTty && typeof process.stdin.setRawMode === "function") {
    try {
      process.stdin.setRawMode(true);
    } catch {
      // ignora
    }
  }
  process.stdin.resume();

  const demux = isTty
    ? null
    : createDockerStreamDemuxer(
        (d) => process.stdout.write(d),
        (d) => process.stderr.write(d)
      );

  const handleOutput = (chunk) => {
    if (!chunk || chunk.length === 0) return;
    if (isTty) {
      process.stdout.write(chunk);
    } else if (demux) {
      demux(chunk);
    }
  };

  if (trailing && trailing.length > 0) {
    handleOutput(trailing);
  }

  socket.on("data", handleOutput);

  const onStdinData = (chunk) => {
    if (!socket.destroyed && socket.writable) {
      socket.write(chunk);
    }
  };
  const onStdinEnd = () => {
    if (!isTty && !socket.destroyed) {
      socket.end();
    }
  };
  process.stdin.on("data", onStdinData);
  process.stdin.on("end", onStdinEnd);

  const onResize = () => {
    void resizeExec(execId);
  };
  if (isTty) {
    void resizeExec(execId);
    process.stdout.on("resize", onResize);
    process.on("SIGWINCH", onResize);
  }

  const cleanup = () => {
    process.stdin.off("data", onStdinData);
    process.stdin.off("end", onStdinEnd);
    process.stdout.off("resize", onResize);
    process.off("SIGWINCH", onResize);
    if (isTty && typeof process.stdin.setRawMode === "function") {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignora
      }
    }
    try {
      process.stdin.pause();
    } catch {
      // ignora
    }
  };

  await new Promise((resolve) => {
    socket.once("close", resolve);
    socket.once("end", resolve);
    socket.once("error", resolve);
  });

  cleanup();

  let exitCode = 0;
  try {
    const inspectExec = await dockerRequest("GET", `/exec/${encodeURIComponent(execId)}/json`);
    if (inspectExec.statusCode === 200 && typeof inspectExec.data?.ExitCode === "number") {
      exitCode = inspectExec.data.ExitCode;
    }
  } catch {
    // ignora
  }
  process.exit(exitCode);
}

main().catch((err) => {
  process.stderr.write(
    `[starlight-theia-shell] Erro ao conectar no container cópia do serviço: ${err?.message || err}\n`
  );
  process.exit(1);
});
