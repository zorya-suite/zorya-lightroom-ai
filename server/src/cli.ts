export interface StdioFlags {
  toolsets?: string;
  readOnly?: string;
}

export interface ParsedCli {
  command: "stdio" | "install-plugin" | "index-presets" | "help" | "version";
  flags: StdioFlags;
  targetDir?: string;
}

const HELP = `zorya-lightroom-ai (forked from Automaat/lightroom-mcp) — MCP bridge & professional editing engine for Adobe Lightroom Classic

USAGE
  lightroom-mcp [stdio] [options]       Run MCP over stdio (default)
  lightroom-mcp install-plugin          Install bundled .lrplugin into Lightroom Modules folder
  lightroom-mcp index-presets <folder>  Index local .xmp presets into external Zorya config dir
  lightroom-mcp --help | --version

OPTIONS (override the matching env var)
  --toolsets <list>            core plus develop, masks, or all, comma-separated
  --read-only[=<value>]        hide and refuse writes; value true/1 or false/0 (default true)

ENV
  LIGHTROOM_MCP_REQUEST_PORT   plugin request port  (default 58763)
  LIGHTROOM_MCP_RESPONSE_PORT  plugin response port (default 58764)
  LIGHTROOM_MCP_TOOLSETS       core plus develop, masks, or all (default core)
  LIGHTROOM_MCP_READ_ONLY      hide and refuse writes: true/1 or false/0 (default true)
  LIGHTROOM_MCP_ALLOWED_CATALOGS
                               refuse writes unless the open catalog matches a
                               file, folder or */? pattern; list split by ; or
                               newline (default locked: no writes until set)
  LIGHTROOM_MCP_TIMEOUT_MS     tool call timeout, 5000-1800000 ms (default 30000)
  LIGHTROOM_MCP_TOKEN_PATH     auth token file outside repo (default ~/.config/lightroom-mcp/token)

The server logs the toolsets, read-only state and ports it uses to stderr at startup.
`;

export function parseCli(argv: string[]): ParsedCli {
  const args = argv.slice(2);
  const first = args[0];
  if (first === "install-plugin") return { command: "install-plugin", flags: {} };
  if (first === "index-presets") {
    const folder = args[1]?.trim();
    if (!folder || folder.startsWith("-")) {
      throw usageError("index-presets requires a local folder path containing .xmp presets.");
    }
    return { command: "index-presets", flags: {}, targetDir: folder };
  }
  return parseStdio(first === "stdio" ? args.slice(1) : args);
}

function parseStdio(args: string[]): ParsedCli {
  const flags: StdioFlags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") return { command: "help", flags: {} };
    if (arg === "--version" || arg === "-v") return { command: "version", flags: {} };
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    if (name === "--toolsets") {
      if (flags.toolsets !== undefined) throw usageError("--toolsets is given more than once.");
      const value = inline ?? args[++i];
      if (value === undefined || value.startsWith("-") || value.trim() === "") {
        throw usageError("--toolsets needs a value, for example --toolsets core,develop,masks.");
      }
      flags.toolsets = value;
    } else if (name === "--read-only") {
      if (flags.readOnly !== undefined) throw usageError("--read-only is given more than once.");
      flags.readOnly = inline ?? "true";
    } else {
      throw usageError(`Unknown ${arg.startsWith("-") ? "option" : "command"}: ${arg}`);
    }
  }
  return { command: "stdio", flags };
}

function usageError(message: string): Error {
  return new Error(`${message}\n\n${HELP}`);
}

export function helpText(): string {
  return HELP;
}
