import net from "node:net";
import { LineBuffer } from "./line-buffer.js";

export interface PluginSocketOptions {
  port: number;
  label: string;
  host?: string;
  reconnectDelayMs?: number;
  onLine?: (line: string) => void;
  onConnect?: () => void;
  onDisconnect?: () => void;
  log?: (msg: string) => void;
}

export function isLocalOrPrivateHost(host: string): boolean {
  const trimmed = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (trimmed === "localhost" || trimmed === "127.0.0.1" || trimmed === "::1") return true;
  if (trimmed === "0.0.0.0" || trimmed === "::" || trimmed === "") return false;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(trimmed)) {
    return trimmed.split(".").every((octet) => Number(octet) <= 255);
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(trimmed);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    if (octets.some((o) => o < 0 || o > 255)) return false;
    const [a, b] = octets;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  if (/^(fc|fd)[0-9a-f]{2}:/i.test(trimmed) || /^fe80:/i.test(trimmed)) return true;
  return false;
}

export class PluginSocket {
  private socket: net.Socket | null = null;
  private connected = false;
  private readonly lines = new LineBuffer();
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  private readonly port: number;
  private readonly host: string;
  private readonly label: string;
  private readonly reconnectDelayMs: number;
  private readonly onLine?: (line: string) => void;
  private readonly onConnect?: () => void;
  private readonly onDisconnect?: () => void;
  private readonly log: (msg: string) => void;

  constructor(opts: PluginSocketOptions) {
    this.port = opts.port;
    this.label = opts.label;
    this.host = opts.host ?? "127.0.0.1";
    if (!isLocalOrPrivateHost(this.host)) {
      throw new Error(
        `Refusing non-local/non-private plugin host "${this.host}". ` +
          `Only localhost (127.0.0.1, ::1) or private RFC1918/RFC4193 network hosts are allowed.`,
      );
    }
    this.reconnectDelayMs = opts.reconnectDelayMs ?? 1000;
    this.onLine = opts.onLine;
    this.onConnect = opts.onConnect;
    this.onDisconnect = opts.onDisconnect;
    this.log = opts.log ?? ((msg: string) => console.error(msg));
  }

  connect(): void {
    if (this.stopped || this.socket) return;
    const sock = new net.Socket();
    sock.setEncoding("utf8");
    this.socket = sock;

    sock.on("connect", () => {
      this.connected = true;
      this.log(`[${this.label}] connected to ${this.host}:${this.port}`);
      this.onConnect?.();
    });

    sock.on("data", (chunk: string) => {
      if (this.onLine) this.lines.push(chunk, this.onLine);
    });

    sock.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "ECONNREFUSED") {
        this.log(`[${this.label}] error: ${err.message}`);
      }
    });

    sock.on("close", () => {
      const wasConnected = this.connected;
      this.connected = false;
      this.socket = null;
      this.lines.clear();
      if (wasConnected) this.log(`[${this.label}] disconnected, reconnecting`);
      if (wasConnected) this.onDisconnect?.();
      this.scheduleReconnect();
    });

    sock.connect(this.port, this.host);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, this.reconnectDelayMs);
  }

  send(line: string): boolean {
    if (!this.socket || !this.connected) return false;
    this.socket.write(line + "\n");
    return true;
  }

  isConnected(): boolean {
    return this.connected;
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
    this.connected = false;
  }
}
