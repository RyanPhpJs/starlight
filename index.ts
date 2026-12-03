import { execSync } from "child_process";
import { Application } from "./src/sys/application";
import { installProcessSignalHandlers } from "./src/sys/processManager";

if (process.env.REBUILD == "1") {
  const out = execSync("node scripts/build-client.mjs");
  process.stdout.write(out);
}

function parseCliPort(argv: string[]): number | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port" || arg === "-p") {
      const next = argv[i + 1];
      if (next) {
        const parsed = Number(next.trim());
        if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
          return parsed;
        }
      }
    } else if (arg.startsWith("--port=")) {
      const parsed = Number(arg.slice("--port=".length).trim());
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        return parsed;
      }
    }
  }
  return undefined;
}

const application = new Application();
installProcessSignalHandlers(async () => {
  await application.stop();
});

application.start(parseCliPort(process.argv.slice(2)));
