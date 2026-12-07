import axios from "axios";
import { KiteConnect } from "kiteconnect";
import { generateSync } from "otplib";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { saveAccessToken } from "./zerodha";

const SESSION_FILE = path.join(process.cwd(), ".zerodha-session.json");

function getRequiredEnv(...names: string[]): string {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value && !value.startsWith("replace_with_")) {
      return value;
    }
  }
  throw new Error(`Missing required environment variable: ${names.join(" or ")}`);
}

function getApiKey(): string {
  return getRequiredEnv("KITE_API_KEY", "ZERODHA_API_KEY");
}

function getApiSecret(): string {
  return getRequiredEnv("KITE_API_SECRET", "ZERODHA_API_SECRET");
}

let kcInstance: InstanceType<typeof KiteConnect> | null = null;

export function getKiteClient(): InstanceType<typeof KiteConnect> {
  if (!kcInstance) {
    kcInstance = new KiteConnect({ api_key: getApiKey() });
  }
  return kcInstance;
}

function extractCookies(
  headers: Record<string, unknown>,
  existingCookies: Record<string, string> = {},
): Record<string, string> {
  const setCookie = headers["set-cookie"];
  if (!Array.isArray(setCookie)) {
    return existingCookies;
  }

  for (const cookieStr of setCookie) {
    if (typeof cookieStr !== "string") continue;
    const [pair] = cookieStr.split(";");
    const eqIndex = pair.indexOf("=");
    if (eqIndex > 0) {
      const key = pair.slice(0, eqIndex).trim();
      const value = pair.slice(eqIndex + 1).trim();
      if (key && value) {
        existingCookies[key] = value;
      }
    }
  }

  return existingCookies;
}

function formatCookieHeader(cookieObj: Record<string, string>): string {
  return Object.entries(cookieObj)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

/**
 * Zerodha invalidates all Kite Connect access tokens daily at 6:00 AM IST (00:30 UTC).
 * Returns true if `createdAtIso` is on or after the most recent 6:00 AM IST reset.
 */
export function isTokenValidForToday(createdAtIso: string): boolean {
  const createdAt = new Date(createdAtIso);
  if (Number.isNaN(createdAt.getTime())) {
    return false;
  }

  const now = new Date();
  // 6:00 AM IST = 00:30 UTC
  const resetUtc = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 30, 0, 0),
  );

  // If current UTC time is before 00:30 UTC (6:00 AM IST), the active reset was yesterday at 00:30 UTC
  if (now.getTime() < resetUtc.getTime()) {
    resetUtc.setUTCDate(resetUtc.getUTCDate() - 1);
  }

  return createdAt.getTime() >= resetUtc.getTime();
}

async function readStoredSession(): Promise<{ accessToken: string; createdAt: string } | null> {
  try {
    const raw = await readFile(SESSION_FILE, "utf8");
    const parsed = JSON.parse(raw) as { accessToken?: unknown; createdAt?: unknown };
    if (
      typeof parsed.accessToken === "string" &&
      parsed.accessToken.length > 0 &&
      typeof parsed.createdAt === "string"
    ) {
      return { accessToken: parsed.accessToken, createdAt: parsed.createdAt };
    }
    return null;
  } catch {
    return null;
  }
}

let refreshPromise: Promise<string> | null = null;

/**
 * Performs the automated Zerodha login + TOTP 2FA handshake and exchanges
 * the resulting request_token for a fresh daily access_token.
 * Concurrent calls share a single in-flight promise to prevent account lockouts.
 */
export async function generateFreshAccessToken(): Promise<string> {
  if (refreshPromise) {
    return refreshPromise;
  }

  refreshPromise = (async () => {
    try {
      const kc = getKiteClient();
      const userId = getRequiredEnv("ZERODHA_USER_ID");
      const password = getRequiredEnv("ZERODHA_PASSWORD");
      const totpSecret = getRequiredEnv("ZERODHA_TOTP_SECRET");
      const apiSecret = getApiSecret();

      let cookies: Record<string, string> = {};

      // 1. Hit the Kite login page to initialize session cookies
      const initRes = await axios.get(kc.getLoginURL(), {
        maxRedirects: 0,
        validateStatus: (status) => status >= 200 && status < 400,
      });
      cookies = extractCookies(initRes.headers as Record<string, unknown>, cookies);

      // 2. Submit User ID and Password
      const loginRes = await axios.post(
        "https://kite.zerodha.com/api/login",
        new URLSearchParams({
          user_id: userId,
          password,
        }),
        {
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: formatCookieHeader(cookies),
          },
        },
      );

      if (loginRes.data?.status !== "success") {
        throw new Error(`Login step failed: ${JSON.stringify(loginRes.data)}`);
      }

      const requestId = loginRes.data?.data?.request_id;
      if (!requestId) {
        throw new Error("Login step did not return a request_id.");
      }
      cookies = extractCookies(loginRes.headers as Record<string, unknown>, cookies);

      // 3. Generate current 6-digit TOTP and complete 2FA
      const totp = generateSync({ secret: totpSecret });

      const twoFaRes = await axios.post(
        "https://kite.zerodha.com/api/twofa",
        new URLSearchParams({
          user_id: userId,
          request_id: requestId,
          twofa_value: totp,
          twofa_type: "totp",
          skip_session: "",
        }),
        {
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: formatCookieHeader(cookies),
          },
        },
      );

      if (twoFaRes.data?.status !== "success") {
        throw new Error(`2FA step failed: ${JSON.stringify(twoFaRes.data)}`);
      }

      cookies = extractCookies(twoFaRes.headers as Record<string, unknown>, cookies);

      // 4. Follow login URL with authenticated cookies to capture request_token from redirect
      let nextUrl: string = kc.getLoginURL();
      let requestToken: string | null = null;

      for (let hop = 0; hop < 5; hop++) {
        const redirectRes = await axios.get(nextUrl, {
          headers: { Cookie: formatCookieHeader(cookies) },
          maxRedirects: 0,
          validateStatus: (status) => status >= 200 && status < 400,
        });
        cookies = extractCookies(redirectRes.headers as Record<string, unknown>, cookies);

        const locationHeader = redirectRes.headers.location;
        if (!locationHeader) {
          throw new Error(`Redirect URL missing from Kite response at ${nextUrl}`);
        }

        const resolvedUrl = new URL(locationHeader, nextUrl);
        requestToken = resolvedUrl.searchParams.get("request_token");
        if (requestToken) {
          break;
        }

        nextUrl = resolvedUrl.toString();
      }

      if (!requestToken) {
        throw new Error(`request_token not found after redirects (last URL: ${nextUrl})`);
      }

      // 5. Exchange request_token for daily access_token
      const session = await kc.generateSession(requestToken, apiSecret);
      kc.setAccessToken(session.access_token);

      await saveAccessToken(session.access_token);
      console.log(`[KiteAuth] Access token refreshed at ${new Date().toISOString()}`);

      return session.access_token;
    } catch (err) {
      const message = axios.isAxiosError(err)
        ? JSON.stringify(err.response?.data ?? err.message)
        : err instanceof Error
          ? err.message
          : String(err);
      console.error("[KiteAuth] Token generation error:", message);
      throw err;
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
}

/**
 * Returns a valid access token for today (post-6:00 AM IST), reusing the
 * persisted session if valid or refreshing automatically if missing/expired.
 */
export async function ensureAccessToken(): Promise<string> {
  const stored = await readStoredSession();
  if (stored && isTokenValidForToday(stored.createdAt)) {
    getKiteClient().setAccessToken(stored.accessToken);
    return stored.accessToken;
  }

  return generateFreshAccessToken();
}

function isTokenException(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as Record<string, unknown>;
  return (
    record.error_type === "TokenException" ||
    record.status === 403 ||
    record.statusCode === 403 ||
    (axios.isAxiosError(err) && err.response?.status === 403)
  );
}

/**
 * Executes a Kite API operation, automatically refreshing the access token
 * once if Kite throws a TokenException (HTTP 403).
 */
export async function withKiteRetry<T>(
  operation: (kc: InstanceType<typeof KiteConnect>) => Promise<T>,
): Promise<T> {
  await ensureAccessToken();
  const kc = getKiteClient();

  try {
    return await operation(kc);
  } catch (err) {
    if (!isTokenException(err)) {
      throw err;
    }

    console.warn("[KiteAuth] TokenException detected; refreshing token and retrying once...");
    await generateFreshAccessToken();
    return operation(kc);
  }
}
