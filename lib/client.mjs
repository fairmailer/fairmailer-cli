import { randomUUID } from "node:crypto";

export class FairMailerApiError extends Error {
  constructor(status, body, retryAfter = null) {
    const err = body?.error && typeof body.error === "object" ? body.error : {};
    super(err.message || `API request failed (HTTP ${status})`);
    this.name = "FairMailerApiError";
    this.status = status;
    this.code = err.code || "api_error";
    this.requestId = err.request_id || null;
    this.retryAfter = retryAfter;
  }
}

export class FairMailerClient {
  constructor({ origin, apiKey = "", timeoutMs = 10_000, userAgent = "fairmailer-cli/0.1.0" }) {
    this.origin = origin.replace(/\/$/, "");
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
    this.userAgent = userAgent;
  }

  async request(
    method,
    path,
    { body, query, idempotencyKey, requireAuth = true, headers: extraHeaders = {} } = {},
  ) {
    if (requireAuth && !this.apiKey) {
      throw new FairMailerApiError(401, {
        error: {
          code: "missing_api_key",
          message:
            "Missing API key. Run `fairmailer auth login` or set FAIRMAILER_API_KEY (use --local for local simulator).",
        },
      });
    }

    const qs = query
      ? new URLSearchParams(
          Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== ""),
        ).toString()
      : "";
    const url = `${this.origin}/v1/${path.replace(/^\//, "")}${qs ? `?${qs}` : ""}`;
    const upper = method.toUpperCase();
    const headers = {
      "Content-Type": "application/json",
      "User-Agent": this.userAgent,
      ...extraHeaders,
    };
    if (requireAuth) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    if (idempotencyKey) {
      headers["Idempotency-Key"] = idempotencyKey;
    }

    return this.#fetchJsonWithRetry(url, {
      method: upper,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  async requestAbsolute(method, absoluteUrl, { body, headers: extraHeaders = {} } = {}) {
    return this.#fetchJsonWithRetry(absoluteUrl, {
      method: method.toUpperCase(),
      headers: {
        "Content-Type": "application/json",
        "User-Agent": this.userAgent,
        ...extraHeaders,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  async downloadBytes(absoluteUrl) {
    const res = await fetch(absoluteUrl, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new FairMailerApiError(res.status, {
        error: {
          code: "download_failed",
          message: `Failed to download attachment/message (HTTP ${res.status}).`,
        },
      });
    }
    return Buffer.from(await res.arrayBuffer());
  }

  async #fetchJsonWithRetry(url, init) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(url, {
          ...init,
          redirect: "error",
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const text = await res.text();
        let data = {};
        if (text) {
          try {
            data = JSON.parse(text);
          } catch {
            data = { error: { message: text.slice(0, 200) } };
          }
        }
        if (!res.ok) {
          const rawRetry = res.headers.get("retry-after");
          const retryAfter = rawRetry && /^\d+$/.test(rawRetry) ? Number(rawRetry) : null;
          const reqIdHeader = res.headers.get("x-request-id");
          if (reqIdHeader && data?.error && !data.error.request_id) {
            data.error.request_id = reqIdHeader;
          }
          throw new FairMailerApiError(res.status, data, retryAfter);
        }
        return data;
      } catch (err) {
        const retryable =
          !(err instanceof FairMailerApiError) ||
          err.status >= 500 ||
          (err.status === 429 && err.retryAfter !== null && err.retryAfter <= 5);
        if (attempt === 2 || !retryable) {
          throw err;
        }
        const waitMs =
          err instanceof FairMailerApiError && err.retryAfter
            ? err.retryAfter * 1000
            : 200 * 2 ** attempt;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }
    throw new Error("Request retries exhausted.");
  }

  newIdempotencyKey() {
    return randomUUID();
  }
}
