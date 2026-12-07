import {
  createOAuthState,
  getKiteConfig,
  KiteConfigurationError,
  stateCookie,
} from "@/lib/zerodha";

export async function GET(): Promise<Response> {
  try {
    const { apiKey } = getKiteConfig();
    const state = createOAuthState();
    const loginUrl = new URL("https://kite.zerodha.com/connect/login");
    loginUrl.searchParams.set("v", "3");
    loginUrl.searchParams.set("api_key", apiKey);
    loginUrl.searchParams.set("redirect_params", new URLSearchParams({ state }).toString());

    return new Response(null, {
      status: 302,
      headers: {
        Location: loginUrl.toString(),
        "Set-Cookie": stateCookie(state, 300),
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    if (error instanceof KiteConfigurationError) {
      return Response.json({ error: error.message }, { status: 503 });
    }
    throw error;
  }
}
