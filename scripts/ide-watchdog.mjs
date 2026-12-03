import http from "node:http";

const parentPid = Number(process.argv[2] || "0");
const dockerSocket = process.argv[3] || process.env.DOCKER_SOCKET || "/var/run/docker.sock";

const watchedContainers = new Set();
let disarmed = false;
let cleaningUp = false;
let lineBuffer = "";

function dockerRequest(method, reqPath) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        socketPath: dockerSocket,
        path: reqPath,
        method,
        timeout: 8000,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          resolve({ statusCode: res.statusCode || 0, body });
        });
      }
    );
    req.on("error", () => resolve({ statusCode: 0, body: "" }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ statusCode: 0, body: "" });
    });
    req.end();
  });
}

async function listRunningIdeContainers() {
  const roles = ["starlight.role=ide-terminal", "starlight.role=ide-server"];
  const ids = new Set();
  for (const roleLabel of roles) {
    const filters = encodeURIComponent(
      JSON.stringify({
        label: [roleLabel],
        status: ["running"],
      })
    );
    const res = await dockerRequest("GET", `/containers/json?filters=${filters}`);
    if (res.statusCode !== 200 || !res.body) continue;
    try {
      const list = JSON.parse(res.body);
      if (Array.isArray(list)) {
        for (const c of list) {
          if (c && c.Id) ids.add(c.Id);
        }
      }
    } catch {
      // ignore
    }
  }
  return Array.from(ids);
}

async function stopContainer(nameOrId) {
  await dockerRequest("POST", `/containers/${encodeURIComponent(nameOrId)}/stop?t=2`);
}

function isParentAlive() {
  if (!Number.isInteger(parentPid) || parentPid <= 1) return false;
  try {
    process.kill(parentPid, 0);
    return true;
  } catch {
    return false;
  }
}

async function triggerEmergencyCleanup() {
  if (disarmed || cleaningUp) return;
  cleaningUp = true;

  try {
    const targets = new Set(watchedContainers);
    const liveIds = await listRunningIdeContainers();
    for (const id of liveIds) {
      targets.add(id);
    }

    await Promise.all(Array.from(targets).map((target) => stopContainer(target)));
  } catch {
    // ignora erros ao tentar desligar containers
  } finally {
    process.exit(0);
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  lineBuffer += chunk;
  let nlIdx = lineBuffer.indexOf("\n");
  while (nlIdx !== -1) {
    const line = lineBuffer.slice(0, nlIdx).trim();
    lineBuffer = lineBuffer.slice(nlIdx + 1);

    if (line === "DISARM") {
      disarmed = true;
      process.exit(0);
    } else if (line.startsWith("WATCH ")) {
      const name = line.slice(6).trim();
      if (name) watchedContainers.add(name);
    } else if (line.startsWith("UNWATCH ")) {
      const name = line.slice(8).trim();
      if (name) watchedContainers.delete(name);
    }

    nlIdx = lineBuffer.indexOf("\n");
  }
});

// O kernel fecha o pipe stdin instantaneamente quando o painel recebe SIGKILL (kill -9)
process.stdin.on("end", () => {
  void triggerEmergencyCleanup();
});
process.stdin.on("close", () => {
  void triggerEmergencyCleanup();
});
process.stdin.resume();

// Fallback de polling do PID pai a cada 500ms
const pollTimer = setInterval(() => {
  if (!isParentAlive()) {
    clearInterval(pollTimer);
    void triggerEmergencyCleanup();
  }
}, 500);

// Mantém o watchdog protegido contra SIGHUP/SIGINT de grupo de terminal para conseguir concluir o stop
process.on("SIGHUP", () => {});
process.on("SIGINT", () => {
  if (!isParentAlive()) {
    void triggerEmergencyCleanup();
  }
});
process.on("SIGTERM", () => {
  if (disarmed) {
    process.exit(0);
  }
  void triggerEmergencyCleanup();
});
