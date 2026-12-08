// A thin client for the TikHub API (https://docs.tikhub.io), which proxies
// the public APIs of social media sites (Douyin, ...) behind a single REST
// API. Every endpoint returns the same envelope:
//
//   { "code": 200, "message": "...", "data": { ... } }
//
// and the actual payload lives in `data`.
//
// TikHub rejects the user agent of its own Python SDK, so a plain browser
// user agent is sent instead (the same workaround douyin_collect applies).

const DEFAULT_MAX_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 500;

export interface TikHubEnvelope<T> {
  code: number;
  message: string;
  data: T;
}

export class TikHubError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: number,
  ) {
    super(message);
    this.name = "TikHubError";
  }
}

function isRetryableError(error: unknown): boolean {
  if (error instanceof TikHubError) {
    return error.status === 429 || (error.status ?? 0) >= 500;
  }
  return true;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

export class TikHubClient {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl = "https://api.tikhub.io",
    private readonly timeoutMs = 60_000,
    private readonly maxRetries = DEFAULT_MAX_RETRIES,
  ) {}

  /**
   * Performs a GET request against the API and returns the `data` field of
   * the response envelope.
   */
  async get<T>(
    path: string,
    params: Record<string, string | number | undefined> = {},
    signal?: AbortSignal,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        return await this.request<T>("GET", path, undefined, params, signal);
      } catch (e) {
        lastError = e;
        if (attempt === this.maxRetries || !isRetryableError(e)) {
          break;
        }
        await delay(RETRY_BASE_DELAY_MS * (attempt + 1), signal);
      }
    }
    throw lastError;
  }

  /**
   * Performs a POST request with a JSON body and returns the `data` field of
   * the response envelope.
   */
  async post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        return await this.request<T>("POST", path, body, {}, signal);
      } catch (e) {
        lastError = e;
        if (attempt === this.maxRetries || !isRetryableError(e)) {
          break;
        }
        await delay(RETRY_BASE_DELAY_MS * (attempt + 1), signal);
      }
    }
    throw lastError;
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    body: unknown,
    params: Record<string, string | number | undefined>,
    signal?: AbortSignal,
  ): Promise<T> {
    const url = new URL(path, this.baseUrl);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }

    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        Accept: "application/json",
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: signal
        ? AbortSignal.any([AbortSignal.timeout(this.timeoutMs), signal])
        : AbortSignal.timeout(this.timeoutMs),
    });

    const raw = await response.text();
    let envelope: TikHubEnvelope<T>;
    try {
      envelope = JSON.parse(raw) as TikHubEnvelope<T>;
    } catch {
      throw new TikHubError(
        `TikHub returned a non-JSON response for ${url.pathname} (status ${response.status})`,
        response.status,
      );
    }

    if (!response.ok || envelope.code !== 200) {
      throw new TikHubError(
        `TikHub request to ${url.pathname} failed (status ${response.status}, code ${envelope.code}): ${envelope.message || "unknown error"}`,
        response.status,
        envelope.code,
      );
    }

    return envelope.data;
  }
}
