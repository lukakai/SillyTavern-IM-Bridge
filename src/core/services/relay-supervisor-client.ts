import { AppError } from "../../shared/errors/app-error";

export type RelaySupervisorAction = "start" | "stop" | "restart" | "refresh";

export interface RelaySupervisorStatus {
  configured: boolean;
  reachable: boolean;
  state: "running" | "stopped" | "unknown";
  label: string | null;
  pid: number | null;
  memoryBytes?: number | null;
  uptimeSeconds?: number | null;
  message: string | null;
}

interface RelaySupervisorClientOptions {
  baseUrl: string | null;
  token: string | null;
  timeoutMs?: number;
}

function optionalText(value: string | null | undefined): string | null {
  const text = String(value ?? "").trim();
  return text || null;
}

function parseStatus(value: unknown, configured: boolean): RelaySupervisorStatus {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AppError("RELAY_SUPERVISOR_INVALID_RESPONSE", "网页中继控制器返回了无效状态", 502);
  }
  const input = value as Record<string, unknown>;
  const state = input.state === "running" || input.state === "stopped" || input.state === "unknown"
    ? input.state
    : "unknown";
  const memoryBytes = typeof input.memoryBytes === "number" && Number.isFinite(input.memoryBytes) && input.memoryBytes >= 0
    ? Math.round(input.memoryBytes)
    : null;
  const uptimeSeconds = typeof input.uptimeSeconds === "number" && Number.isFinite(input.uptimeSeconds) && input.uptimeSeconds >= 0
    ? Math.floor(input.uptimeSeconds)
    : null;
  return {
    configured,
    reachable: input.reachable !== false,
    state,
    label: optionalText(typeof input.label === "string" ? input.label : null),
    pid: Number.isInteger(input.pid) ? Number(input.pid) : null,
    memoryBytes,
    uptimeSeconds,
    message: optionalText(typeof input.message === "string" ? input.message : null),
  };
}

/** Client for the fixed-action headless relay supervisor / controller. */
export class RelaySupervisorClient {
  private readonly baseUrl: string | null;
  private readonly token: string | null;
  private readonly timeoutMs: number;

  public constructor(options: RelaySupervisorClientOptions) {
    this.baseUrl = optionalText(options.baseUrl)?.replace(/\/+$/, "") ?? null;
    this.token = optionalText(options.token);
    this.timeoutMs = Math.max(1_000, options.timeoutMs ?? 10_000);
  }

  public isConfigured(): boolean {
    return Boolean(this.baseUrl && this.token);
  }

  public async getStatus(): Promise<RelaySupervisorStatus> {
    if (!this.isConfigured()) {
      return {
        configured: false,
        reachable: false,
        state: "unknown",
        label: null,
        pid: null,
        memoryBytes: null,
        uptimeSeconds: null,
        message: "未配置中继控制器",
      };
    }
    return parseStatus(await this.request("/v1/status"), true);
  }

  public async execute(action: RelaySupervisorAction): Promise<RelaySupervisorStatus> {
    if (!this.isConfigured()) {
      throw new AppError("RELAY_SUPERVISOR_NOT_CONFIGURED", "网页中继控制器尚未配置", 503);
    }
    return parseStatus(await this.request("/v1/relay", { action }), true);
  }

  private async request(pathname: string, body?: Record<string, string>): Promise<unknown> {
    let target: URL;
    try {
      target = new URL(pathname, `${this.baseUrl}/`);
    } catch {
      throw new AppError("RELAY_SUPERVISOR_INVALID_URL", "网页中继控制器地址无效", 500);
    }
    if (!/^https?:$/.test(target.protocol) || target.username || target.password) {
      throw new AppError("RELAY_SUPERVISOR_INVALID_URL", "网页中继控制器地址必须是无账号密码的 http 或 https 地址", 500);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(target, {
        method: body ? "POST" : "GET",
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      const raw = await response.text();
      let parsed: unknown = null;
      try { parsed = raw ? JSON.parse(raw) : null; } catch { /* handled below */ }
      if (!response.ok) {
        const detail = parsed && typeof parsed === "object" && "error" in parsed
          ? String((parsed as { error?: unknown }).error ?? "")
          : "";
        throw new AppError("RELAY_SUPERVISOR_REQUEST_FAILED", `网页中继控制器请求失败：${detail || response.status}`, 502);
      }
      return parsed;
    } catch (error) {
      if (error instanceof AppError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new AppError("RELAY_SUPERVISOR_UNREACHABLE", `无法连接网页中继控制器：${message}`, 502);
    } finally {
      clearTimeout(timer);
    }
  }
}
