/** Tiny dependency-free ANSI logger for a readable packing-station console. */

const useColor = process.stdout.isTTY === true && !process.env.NO_COLOR;

const wrap = (open: number, close: number) => (text: string | number): string =>
  useColor ? `\x1b[${open}m${text}\x1b[${close}m` : String(text);

export const c = {
  bold: wrap(1, 22),
  dim: wrap(2, 22),
  red: wrap(31, 39),
  green: wrap(32, 39),
  yellow: wrap(33, 39),
  blue: wrap(34, 39),
  magenta: wrap(35, 39),
  cyan: wrap(36, 39),
  gray: wrap(90, 39),
};

function timestamp(): string {
  const d = new Date();
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return c.gray(`${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`);
}

type Tag = "relay" | "job" | "ack" | "hold" | "rpc" | "scale" | "fault" | "http" | "sim" | "error";

const TAGS: Record<Tag, string> = {
  relay: c.cyan("RELAY"),
  job: c.blue(" JOB "),
  ack: c.green(" ACK "),
  hold: c.yellow("HOLD "),
  rpc: c.magenta(" RPC "),
  scale: c.cyan("SCALE"),
  fault: c.red("FAULT"),
  http: c.gray("HTTP "),
  sim: c.bold(" SIM "),
  error: c.red("ERROR"),
};

const INDENT = " ".repeat(22);

export function log(tag: Tag, message: string, details: string[] = []): void {
  const lines = [`${timestamp()}  ${TAGS[tag]}  ${message}`];
  for (const detail of details) {
    lines.push(`${INDENT}${c.gray("│")} ${detail}`);
  }
  console.log(lines.join("\n"));
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}
