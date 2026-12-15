import fs from "node:fs";
import path from "node:path";
import { isLocalOrPrivateHost } from "../plugin-socket.js";
import {
  assertPathOutsideRepo,
  MAX_CLOUD_PREVIEW_EDGE,
  redactSensitiveText,
  resolveZoryaConfigDir,
  stripSensitiveExif,
  verifyDownscaledPreview,
  type EssentialExif,
} from "./privacy.js";

export type ModelProvider = "ollama" | "gemini" | "groq" | "colab";

export type RouterTaskType =
  | "vision_analysis"
  | "second_opinion"
  | "classification"
  | "summarization"
  | "plain_explanation"
  | "high_volume_local"
  | "private_laptop_only";

export interface PerBatchCloudAuthorization {
  authorized: boolean;
  batch_id: string;
  authorized_by: string;
  downscaled_preview_only: boolean;
  granted_at: string;
}

export interface RouterConfig {
  ollamaHost: string;
  ollamaVisionModel: string;
  ollamaTextModel: string;
  geminiApiKey?: string;
  geminiModel: string;
  groqApiKey?: string;
  groqModel: string;
  maxCloudPreviewEdge: number;
}

export interface ModelUsageMetrics {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  latency_ms?: number;
}

export interface ModelAuditEntry {
  timestamp: string;
  batch_id: string;
  task: RouterTaskType;
  provider: ModelProvider;
  model: string;
  local: boolean;
  metadata_stripped: true;
  preview_dimensions?: { width: number; height: number };
  usage?: ModelUsageMetrics;
}

export interface RouteRequest {
  task: RouterTaskType;
  batchId: string;
  prompt: string;
  mustStayLocal?: boolean;
  preferSecondOpinion?: boolean;
  batchAuthorization?: PerBatchCloudAuthorization;
  preview?: {
    base64Jpeg: string;
    width: number;
    height: number;
  };
  rawExif?: Record<string, unknown>;
}

export interface RoutedModelResponse {
  provider: ModelProvider;
  model: string;
  local: boolean;
  text: string;
  sanitizedExif: EssentialExif;
  audit: ModelAuditEntry;
}

export type ProviderTransport = (req: {
  provider: "ollama" | "gemini" | "groq";
  model: string;
  endpoint: string;
  prompt: string;
  sanitizedExif: EssentialExif;
  preview?: { base64Jpeg: string; width: number; height: number };
  headers: Record<string, string>;
}) => Promise<{ text: string; usage?: ModelUsageMetrics }>;

export class CloudAuthorizationError extends Error {
  readonly code = "CLOUD_BATCH_AUTH_REQUIRED";
  constructor(message: string) {
    super(message);
    this.name = "CloudAuthorizationError";
  }
}

export function loadRouterConfig(env: NodeJS.ProcessEnv = process.env): RouterConfig {
  let fileConfig: Record<string, unknown> = {};
  const externalConfigPath = env.ZORYA_ROUTER_CONFIG_PATH?.trim()
    ? assertPathOutsideRepo(env.ZORYA_ROUTER_CONFIG_PATH.trim(), "ZORYA_ROUTER_CONFIG_PATH")
    : path.join(resolveZoryaConfigDir(env), "router.json");

  if (fs.existsSync(externalConfigPath)) {
    const parsed: unknown = JSON.parse(fs.readFileSync(externalConfigPath, "utf8"));
    if (parsed && typeof parsed === "object") {
      fileConfig = parsed as Record<string, unknown>;
    }
  }

  const ollamaHost = String(env.OLLAMA_HOST ?? fileConfig.ollamaHost ?? "http://127.0.0.1:11434").trim();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(ollamaHost);
  } catch {
    throw new Error(`Invalid OLLAMA_HOST URL: "${ollamaHost}".`);
  }
  if (!isLocalOrPrivateHost(parsedUrl.hostname)) {
    throw new Error(
      `OLLAMA_HOST ("${parsedUrl.hostname}") must point to localhost or a private network address so local data never leaves the LAN.`,
    );
  }

  const geminiApiKey = (env.GEMINI_API_KEY ?? (typeof fileConfig.geminiApiKey === "string" ? fileConfig.geminiApiKey : undefined))?.trim() || undefined;
  const groqApiKey = (env.GROQ_API_KEY ?? (typeof fileConfig.groqApiKey === "string" ? fileConfig.groqApiKey : undefined))?.trim() || undefined;

  return {
    ollamaHost: ollamaHost.replace(/\/+$/, ""),
    ollamaVisionModel: String(env.ZORYA_OLLAMA_VISION_MODEL ?? fileConfig.ollamaVisionModel ?? "qwen2.5vl:7b"),
    ollamaTextModel: String(env.ZORYA_OLLAMA_TEXT_MODEL ?? fileConfig.ollamaTextModel ?? "llama3.2:3b"),
    ...(geminiApiKey ? { geminiApiKey } : {}),
    geminiModel: String(env.ZORYA_GEMINI_MODEL ?? fileConfig.geminiModel ?? "gemini-2.5-flash"),
    ...(groqApiKey ? { groqApiKey } : {}),
    groqModel: String(env.ZORYA_GROQ_MODEL ?? fileConfig.groqModel ?? "llama-3.3-70b-versatile"),
    maxCloudPreviewEdge: MAX_CLOUD_PREVIEW_EDGE,
  };
}

function verifyBatchCloudConsent(auth: PerBatchCloudAuthorization | undefined, batchId: string, provider: string): void {
  if (!auth || auth.authorized !== true || auth.downscaled_preview_only !== true) {
    throw new CloudAuthorizationError(
      `Cloud provider "${provider}" blocked: explicit per-batch authorization (authorized=true, downscaled_preview_only=true) was not granted for batch "${batchId}".`,
    );
  }
  if (auth.batch_id !== batchId) {
    throw new CloudAuthorizationError(
      `Cloud provider "${provider}" blocked: authorization batch_id "${auth.batch_id}" does not match current batch "${batchId}".`,
    );
  }
  if (typeof auth.authorized_by !== "string" || auth.authorized_by.trim() === "") {
    throw new CloudAuthorizationError(`Cloud provider "${provider}" blocked: authorized_by must identify the human approver.`);
  }
}

const defaultHttpTransport: ProviderTransport = async (req) => {
  const started = Date.now();
  if (req.provider === "ollama") {
    const body: Record<string, unknown> = {
      model: req.model,
      prompt: `${req.prompt}\n\nEssential EXIF: ${JSON.stringify(req.sanitizedExif)}`,
      stream: false,
    };
    if (req.preview) body.images = [req.preview.base64Jpeg];
    const res = await fetch(`${req.endpoint}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...req.headers },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const json = (await res.json()) as { response?: string; prompt_eval_count?: number; eval_count?: number };
    return {
      text: String(json.response ?? ""),
      usage: {
        prompt_tokens: json.prompt_eval_count,
        completion_tokens: json.eval_count,
        total_tokens: (json.prompt_eval_count ?? 0) + (json.eval_count ?? 0),
        latency_ms: Date.now() - started,
      },
    };
  }

  if (req.provider === "gemini") {
    const parts: Array<Record<string, unknown>> = [
      { text: `${req.prompt}\n\nSanitized EXIF: ${JSON.stringify(req.sanitizedExif)}` },
    ];
    if (req.preview) {
      parts.push({
        inline_data: { mime_type: "image/jpeg", data: req.preview.base64Jpeg },
      });
    }
    const res = await fetch(req.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...req.headers },
      body: JSON.stringify({ contents: [{ parts }] }),
    });
    if (!res.ok) throw new Error(`Gemini API HTTP ${res.status}`);
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
    };
    return {
      text: json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "",
      usage: {
        prompt_tokens: json.usageMetadata?.promptTokenCount,
        completion_tokens: json.usageMetadata?.candidatesTokenCount,
        total_tokens: json.usageMetadata?.totalTokenCount,
        latency_ms: Date.now() - started,
      },
    };
  }

  const res = await fetch(req.endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...req.headers },
    body: JSON.stringify({
      model: req.model,
      messages: [
        {
          role: "user",
          content: `${req.prompt}\n\nSanitized EXIF: ${JSON.stringify(req.sanitizedExif)}`,
        },
      ],
      temperature: 0.2,
    }),
  });
  if (!res.ok) throw new Error(`Groq API HTTP ${res.status}`);
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  };
  return {
    text: json.choices?.[0]?.message?.content ?? "",
    usage: {
      prompt_tokens: json.usage?.prompt_tokens,
      completion_tokens: json.usage?.completion_tokens,
      total_tokens: json.usage?.total_tokens,
      latency_ms: Date.now() - started,
    },
  };
};

export class ModelRouter {
  private readonly config: RouterConfig;
  private readonly transport: ProviderTransport;
  private readonly auditLog: ModelAuditEntry[] = [];

  constructor(config: RouterConfig, transport: ProviderTransport = defaultHttpTransport) {
    this.config = config;
    this.transport = transport;
  }

  getAuditLog(): readonly ModelAuditEntry[] {
    return [...this.auditLog];
  }

  selectRoute(req: RouteRequest): { provider: "ollama" | "gemini" | "groq"; model: string; local: boolean } {
    if (req.mustStayLocal || req.task === "high_volume_local" || req.task === "private_laptop_only") {
      const model = req.preview ? this.config.ollamaVisionModel : this.config.ollamaTextModel;
      return { provider: "ollama", model, local: true };
    }

    const hasValidCloudConsent = Boolean(
      req.batchAuthorization
      && req.batchAuthorization.authorized === true
      && req.batchAuthorization.downscaled_preview_only === true
      && req.batchAuthorization.batch_id === req.batchId
      && req.batchAuthorization.authorized_by.trim() !== "",
    );

    if (req.task === "second_opinion" || req.preferSecondOpinion) {
      verifyBatchCloudConsent(req.batchAuthorization, req.batchId, "gemini");
      if (!this.config.geminiApiKey) {
        throw new Error("GEMINI_API_KEY is not configured in environment or external router.json.");
      }
      return { provider: "gemini", model: this.config.geminiModel, local: false };
    }

    if (req.task === "vision_analysis") {
      if (hasValidCloudConsent && this.config.geminiApiKey) {
        return { provider: "gemini", model: this.config.geminiModel, local: false };
      }
      return { provider: "ollama", model: this.config.ollamaVisionModel, local: true };
    }

    if (req.task === "classification" || req.task === "summarization" || req.task === "plain_explanation") {
      if (hasValidCloudConsent && this.config.groqApiKey) {
        return { provider: "groq", model: this.config.groqModel, local: false };
      }
      return { provider: "ollama", model: this.config.ollamaTextModel, local: true };
    }

    return { provider: "ollama", model: this.config.ollamaTextModel, local: true };
  }

  async dispatch(req: RouteRequest): Promise<RoutedModelResponse> {
    const target = this.selectRoute(req);
    const sanitizedExif = stripSensitiveExif(req.rawExif);
    const sanitizedPrompt = redactSensitiveText(req.prompt);

    if (!target.local) {
      verifyBatchCloudConsent(req.batchAuthorization, req.batchId, target.provider);
      if (req.preview) {
        verifyDownscaledPreview(req.preview, this.config.maxCloudPreviewEdge);
      }
      if (target.provider === "groq" && req.preview) {
        throw new Error("Groq text route must not receive image bytes; route vision previews to Ollama or authorized Gemini.");
      }
    }

    let endpoint = this.config.ollamaHost;
    const headers: Record<string, string> = {};
    if (target.provider === "gemini") {
      endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(target.model)}:generateContent`;
      headers["x-goog-api-key"] = this.config.geminiApiKey ?? "";
    } else if (target.provider === "groq") {
      endpoint = "https://api.groq.com/openai/v1/chat/completions";
      headers.Authorization = `Bearer ${this.config.groqApiKey ?? ""}`;
    }

    const result = await this.transport({
      provider: target.provider,
      model: target.model,
      endpoint,
      prompt: sanitizedPrompt,
      sanitizedExif,
      ...(req.preview ? { preview: req.preview } : {}),
      headers,
    });

    const audit: ModelAuditEntry = {
      timestamp: new Date().toISOString(),
      batch_id: req.batchId,
      task: req.task,
      provider: target.provider,
      model: target.model,
      local: target.local,
      metadata_stripped: true,
      ...(req.preview ? { preview_dimensions: { width: req.preview.width, height: req.preview.height } } : {}),
      ...(result.usage ? { usage: result.usage } : {}),
    };
    this.auditLog.push(audit);

    return {
      provider: target.provider,
      model: target.model,
      local: target.local,
      text: redactSensitiveText(result.text),
      sanitizedExif,
      audit,
    };
  }
}

export interface ColabBatchItemInput {
  photo_id: string;
  shoot_type: string;
  preview: { base64Jpeg: string; width: number; height: number };
  rawExif?: Record<string, unknown>;
  currentSettings?: Record<string, number>;
}

/**
 * Optional file-based Google Colab heavy-batch bundle exporter.
 * Writes sanitized downscaled previews + stripped EXIF to an external folder outside the repo,
 * with ZERO saved API keys, tokens, or personal client paths.
 */
export function exportColabBatchBundle(opts: {
  batchId: string;
  outputFilePath: string;
  authorization: PerBatchCloudAuthorization;
  items: ReadonlyArray<ColabBatchItemInput>;
}): string {
  verifyBatchCloudConsent(opts.authorization, opts.batchId, "colab");
  const outPath = assertPathOutsideRepo(opts.outputFilePath, "Colab bundle output file");
  const sanitizedItems = opts.items.map((item) => {
    verifyDownscaledPreview(item.preview, MAX_CLOUD_PREVIEW_EDGE);
    return {
      photo_id: String(item.photo_id),
      shoot_type: item.shoot_type,
      essential_exif: stripSensitiveExif(item.rawExif),
      current_settings: item.currentSettings ?? {},
      preview: {
        mime_type: "image/jpeg",
        width: item.preview.width,
        height: item.preview.height,
        base64_jpeg: item.preview.base64Jpeg,
      },
    };
  });

  const payload = {
    schema: "zorya-colab-batch-v1",
    batch_id: opts.batchId,
    created_at: new Date().toISOString(),
    secrets_included: false,
    privacy_notice: "Editing analysis only — never publishing consent. Delete temporary Colab runtime files immediately after completion.",
    items: sanitizedItems,
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), "utf8");
  return outPath;
}
