import { spawn } from "node:child_process";

const children = [
  spawn("npm", ["run", "dev:server"], { stdio: "inherit", env: process.env }),
  spawn("npm", ["run", "dev:client"], { stdio: "inherit", env: process.env }),
];

let exiting = false;

function shutdown(signal) {
  if (exiting) return;
  exiting = true;
  for (const child of children) {
    if (!child.killed) {
      child.kill(signal);
    }
  }
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

for (const child of children) {
  child.on("exit", (code) => {
    if (!exiting) {
      shutdown("SIGTERM");
      process.exitCode = code ?? 0;
    }
  });
}
