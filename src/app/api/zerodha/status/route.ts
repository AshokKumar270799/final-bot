import {
  clearAccessToken,
  getKiteConfig,
  KiteApiError,
  KiteConfigurationError,
  readAccessToken,
  verifyAccessToken,
} from "@/lib/zerodha";

export async function GET(): Promise<Response> {
  const accessToken = await readAccessToken();
  if (!accessToken) {
    return Response.json({ connected: false });
  }

  try {
    const { apiKey } = getKiteConfig();
    await verifyAccessToken(apiKey, accessToken);
    return Response.json({ connected: true });
  } catch (error) {
    if (error instanceof KiteConfigurationError) {
      return Response.json({ error: error.message }, { status: 503 });
    }
    if (error instanceof KiteApiError && [401, 403].includes(error.status)) {
      await clearAccessToken();
      return Response.json(
        { connected: false, message: "The Kite session expired or was invalidated. Connect again." },
        { status: 401 },
      );
    }
    if (error instanceof KiteApiError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
}
