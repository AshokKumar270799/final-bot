import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const SESSION_FILE = path.join(process.cwd(), ".zerodha-session.json");
export const OAUTH_STATE_COOKIE = "zerodha_oauth_state";

type KiteSession = {
  accessToken: string;
  createdAt: string;
};

export class KiteConfigurationError extends Error {}

export class KiteApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value || value.startsWith("replace_with_")) {
    throw new KiteConfigurationError(`${name} is not configured.`);
  }
  return value;
}

export function getKiteConfig() {
  const apiKey = requiredEnv("ZERODHA_API_KEY");
  const apiSecret = requiredEnv("ZERODHA_API_SECRET");
  const redirectUrlValue = requiredEnv("ZERODHA_REDIRECT_URL");

  let redirectUrl: URL;
  try {
    redirectUrl = new URL(redirectUrlValue);
  } catch {
    throw new KiteConfigurationError("ZERODHA_REDIRECT_URL must be a valid URL.");
  }

  const isLocalHttp =
    redirectUrl.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(redirectUrl.hostname);
  if (
    (redirectUrl.protocol !== "https:" && !isLocalHttp) ||
    redirectUrl.pathname !== "/api/zerodha/callback" ||
    redirectUrl.search ||
    redirectUrl.hash
  ) {
    throw new KiteConfigurationError(
      "ZERODHA_REDIRECT_URL must be HTTPS, or localhost for development, and end with /api/zerodha/callback.",
    );
  }

  return { apiKey, apiSecret, redirectUrl };
}

export function createOAuthState(): string {
  return randomBytes(32).toString("hex");
}

export function matchesOAuthState(expected: string | null, actual: string | null): boolean {
  if (!expected || !actual) {
    return false;
  }

  const expectedBytes = Buffer.from(expected);
  const actualBytes = Buffer.from(actual);
  return (
    expectedBytes.length === actualBytes.length &&
    timingSafeEqual(expectedBytes, actualBytes)
  );
}

export function stateCookie(state: string, maxAge: number): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${OAUTH_STATE_COOKIE}=${state}; Path=/api/zerodha/callback; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function getCookie(request: Request, name: string): string | null {
  const cookie = request.headers
    .get("cookie")
    ?.split(";")
    .map((item) => item.trim())
    .find((item) => item.startsWith(`${name}=`));

  return cookie ? cookie.slice(name.length + 1) : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function readKiteResponse(response: Response): Promise<Record<string, unknown>> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new KiteApiError("Kite returned an invalid response.", 502);
  }

  if (!isRecord(payload)) {
    throw new KiteApiError("Kite returned an invalid response.", 502);
  }

  return payload;
}

export async function exchangeRequestToken(
  apiKey: string,
  apiSecret: string,
  requestToken: string,
): Promise<string> {
  const checksum = createHash("sha256")
    .update(`${apiKey}${requestToken}${apiSecret}`)
    .digest("hex");
  const body = new URLSearchParams({
    api_key: apiKey,
    request_token: requestToken,
    checksum,
  });

  let response: Response;
  try {
    response = await fetch("https://api.kite.trade/session/token", {
      method: "POST",
      headers: { "X-Kite-Version": "3" },
      body,
      cache: "no-store",
    });
  } catch {
    throw new KiteApiError("Could not reach Kite's token API.", 502);
  }

  const payload = await readKiteResponse(response);
  if (!response.ok || payload.status !== "success") {
    throw new KiteApiError(
      `Kite rejected the token exchange (HTTP ${response.status}).`,
      response.status >= 400 ? response.status : 502,
    );
  }

  const accessToken = isRecord(payload.data) ? payload.data.access_token : undefined;
  if (typeof accessToken !== "string" || accessToken.length === 0) {
    throw new KiteApiError("Kite did not return an access token.", 502);
  }

  return accessToken;
}

export async function verifyAccessToken(apiKey: string, accessToken: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch("https://api.kite.trade/user/profile", {
      headers: {
        Authorization: `token ${apiKey}:${accessToken}`,
        "X-Kite-Version": "3",
      },
      cache: "no-store",
    });
  } catch {
    throw new KiteApiError("Could not reach Kite's profile API.", 502);
  }

  const payload = await readKiteResponse(response);
  if (!response.ok || payload.status !== "success") {
    throw new KiteApiError(
      `Kite could not verify the access token (HTTP ${response.status}).`,
      response.status >= 400 ? response.status : 502,
    );
  }
}

export async function saveAccessToken(accessToken: string): Promise<void> {
  const temporaryFile = `${SESSION_FILE}.${randomBytes(8).toString("hex")}.tmp`;

  try {
    await writeFile(
      temporaryFile,
      JSON.stringify({ accessToken, createdAt: new Date().toISOString() } satisfies KiteSession),
      { encoding: "utf8", flag: "wx", mode: 0o600 },
    );
    await rename(temporaryFile, SESSION_FILE);
  } finally {
    await rm(temporaryFile, { force: true });
  }
}

export async function readAccessToken(): Promise<string | null> {
  let content: string;
  try {
    content = await readFile(SESSION_FILE, "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }

  let session: unknown;
  try {
    session = JSON.parse(content);
  } catch {
    throw new Error("The local Zerodha session file is invalid. Reconnect to Kite.");
  }

  if (
    !isRecord(session) ||
    typeof session.accessToken !== "string" ||
    session.accessToken.length === 0
  ) {
    throw new Error("The local Zerodha session file is invalid. Reconnect to Kite.");
  }

  return session.accessToken;
}

export async function clearAccessToken(): Promise<void> {
  await rm(SESSION_FILE, { force: true });
}
