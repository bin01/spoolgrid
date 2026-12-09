import { startControlServer } from "./control-server.js";
import { c, log } from "./log.js";
import { DEFAULT_CONFIG, WarehouseSimulator } from "./simulator.js";

const env = process.env;

const sim = new WarehouseSimulator({
  relayUrl: env.RELAY_URL ?? DEFAULT_CONFIG.relayUrl,
  token: env.SPOOLGRID_TOKEN ?? env.SPOOLGRID_API_KEY ?? DEFAULT_CONFIG.token,
  locationId: env.LOCATION_ID ?? DEFAULT_CONFIG.locationId,
  locationHint: env.LOCATION_HINT ?? DEFAULT_CONFIG.locationHint,
  stationId: env.STATION_ID ?? DEFAULT_CONFIG.stationId,
  agentId: env.AGENT_ID ?? DEFAULT_CONFIG.agentId,
});

const controlHost = env.SIM_CONTROL_HOST ?? "127.0.0.1";
const controlPort = Number.parseInt(env.SIM_CONTROL_PORT ?? "8789", 10);

console.log(
  [
    "",
    `  ${c.bold("SpoolGrid")} ${c.gray("·")} warehouse agent simulator`,
    `  ${c.gray("location")}  ${sim.config.locationId} ${c.gray(`(${sim.config.locationHint})`)}  ${c.gray("station")} ${sim.config.stationId}  ${c.gray("agent")} ${sim.config.agentId}`,
    `  ${c.gray("relay   ")}  ${sim.config.relayUrl}`,
    `  ${c.gray("control ")}  http://${controlHost}:${controlPort}/sim/status`,
    "",
  ].join("\n"),
);

try {
  const server = await startControlServer(sim, { host: controlHost, port: controlPort });
  log("sim", `Chaos control server listening on ${c.bold(`http://${controlHost}:${controlPort}`)}`);

  sim.start();

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log("sim", `${signal} received — disconnecting agent`);
    sim.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1_000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
} catch (err) {
  log("error", `Failed to start control server on ${controlHost}:${controlPort}: ${(err as Error).message}`);
  process.exit(1);
}
