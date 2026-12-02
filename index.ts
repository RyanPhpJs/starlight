import { execSync } from "child_process";
import { Application } from "./src/sys/application";
import { installProcessSignalHandlers } from "./src/sys/processManager";

if (process.env.REBUILD == "1") {
  const out = execSync("node scripts/build-client.mjs");
  process.stdout.write(out);
}

const application = new Application();
installProcessSignalHandlers(async () => {
  await application.stop();
});

application.start(2053);
