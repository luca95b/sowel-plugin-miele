/** Miele 3rd Party API: OAuth2 tokens, requests and the live event stream. */

import type { FillingLevels, MieleDevice } from "./mapping.js";

const AUTH = "https://auth.domestic.miele-iot.com/partner/realms/mcs/protocol/openid-connect";
const API = "https://api.mcs3.miele.com/v1";
const SCOPE = "openid mcs_thirdparty_read";
const REQUEST_TIMEOUT_MS = 20_000;
/** The server pings after 20 s without an event. */
const SILENCE_MS = 120_000;
const EXPIRY_MARGIN_MS = 60_000;

/** The user has to connect again: retrying cannot help. */
export class AuthError extends Error {}

/** The plugin's own settings, by short key. */
export interface Store {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

export interface StreamEvent {
  event: string;
  data: string;
}

/** Splits a Server-Sent Events stream, whatever the network chunks are. */
export class SseParser {
  private buffer = "";

  push(chunk: string): StreamEvent[] {
    this.buffer += chunk;
    const events: StreamEvent[] = [];
    for (;;) {
      const end = /\r?\n\r?\n/.exec(this.buffer);
      if (!end) return events;
      const block = this.buffer.slice(0, end.index);
      this.buffer = this.buffer.slice(end.index + end[0].length);
      let event = "message";
      const data: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        const [, field, value] = /^(\w+): ?(.*)$/.exec(line) ?? [];
        if (field === "event") event = value;
        else if (field === "data") data.push(value);
      }
      events.push({ event, data: data.join("\n") });
    }
  }
}

export class MieleClient {
  private refreshing: Promise<string> | null = null;

  constructor(
    private readonly store: Store,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  authorizeUrl(): string | null {
    const client_id = this.store.get("client_id");
    const redirect_uri = this.store.get("redirect_uri");
    if (!client_id || !redirect_uri) return null;
    const query = new URLSearchParams({ client_id, redirect_uri, response_type: "code" });
    // Miele documents the scopes joined with %20, URLSearchParams would write "+".
    return `${AUTH}/auth?${query}&scope=${encodeURIComponent(SCOPE)}`;
  }

  async exchangeCode(code: string): Promise<void> {
    await this.requestToken({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.store.get("redirect_uri") ?? "",
    });
  }

  async getDevices(): Promise<Record<string, MieleDevice>> {
    return (await this.getJson("/devices")) as Record<string, MieleDevice>;
  }

  async getFillingLevels(id: string): Promise<FillingLevels | null> {
    return (await this.getJson(
      `/devices/${encodeURIComponent(id)}/fillingLevels`,
    )) as FillingLevels | null;
  }

  /** Resolves when the server closes the stream, rejects on an error or after a long silence. */
  async listen(onEvent: (event: StreamEvent) => void, signal: AbortSignal): Promise<void> {
    const silence = new AbortController();
    const arm = (): NodeJS.Timeout =>
      setTimeout(() => silence.abort(new Error("Miele event stream is silent")), SILENCE_MS);
    let timer = arm();
    try {
      const res = await this.request(
        "/devices/all/events",
        "text/event-stream",
        AbortSignal.any([signal, silence.signal]),
      );
      if (!res.body) throw new Error("Miele event stream has no body");
      const parser = new SseParser();
      const decoder = new TextDecoder();
      for await (const chunk of res.body) {
        clearTimeout(timer);
        timer = arm();
        for (const event of parser.push(decoder.decode(chunk, { stream: true }))) onEvent(event);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async getJson(path: string): Promise<unknown> {
    const res = await this.request(
      path,
      "application/json",
      AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    );
    return res.json();
  }

  private async request(path: string, accept: string, signal: AbortSignal): Promise<Response> {
    const send = async (token: string): Promise<Response> =>
      this.fetchFn(`${API}${path}`, {
        headers: { Accept: accept, Authorization: `Bearer ${token}` },
        signal,
      });
    let res = await send(await this.accessToken());
    if (res.status === 401) {
      res = await send(await this.refresh());
      if (res.status === 401) throw new AuthError("Miele refuses the access token");
    }
    // The path holds the serial number: it stays out of the message.
    if (!res.ok) throw new Error(`Miele API answered HTTP ${res.status}`);
    return res;
  }

  private async accessToken(): Promise<string> {
    const token = this.store.get("access_token");
    const expiresAt = Number(this.store.get("token_expires_at") ?? 0);
    if (token && Date.now() < expiresAt - EXPIRY_MARGIN_MS) return token;
    return this.refresh();
  }

  /** One refresh at a time: Miele may deactivate a client that asks for too many tokens. */
  private refresh(): Promise<string> {
    this.refreshing ??= this.doRefresh().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async doRefresh(): Promise<string> {
    const refresh_token = this.store.get("refresh_token");
    if (!refresh_token) throw new AuthError("No Miele authorization yet");
    return this.requestToken({ grant_type: "refresh_token", refresh_token });
  }

  private async requestToken(params: Record<string, string>): Promise<string> {
    const res = await this.fetchFn(`${AUTH}/token`, {
      method: "POST",
      body: new URLSearchParams({
        ...params,
        client_id: this.store.get("client_id") ?? "",
        client_secret: this.store.get("client_secret") ?? "",
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 400 || res.status === 401) {
      const { error } = (await res.json().catch(() => ({}))) as { error?: string };
      throw new AuthError(`Miele refuses the authorization (${error ?? `HTTP ${res.status}`})`);
    }
    if (!res.ok) throw new Error(`Miele login answered HTTP ${res.status}`);
    const body = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!body.access_token) throw new Error("Miele login answered without a token");
    // The refresh token first: the old one may already be void.
    if (body.refresh_token) this.store.set("refresh_token", body.refresh_token);
    this.store.set("access_token", body.access_token);
    this.store.set("token_expires_at", String(Date.now() + (body.expires_in ?? 3600) * 1000));
    return body.access_token;
  }
}
