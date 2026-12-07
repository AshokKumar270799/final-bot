import {
  exchangeRequestToken,
  getCookie,
  getKiteConfig,
  KiteApiError,
  KiteConfigurationError,
  matchesOAuthState,
  OAUTH_STATE_COOKIE,
  saveAccessToken,
  stateCookie,
  verifyAccessToken,
} from "@/lib/zerodha";

function callbackResponse(
  body: { connected: boolean; message?: string; error?: string },
  status: number,
): Response {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Set-Cookie": stateCookie("", 0),
    },
  });
}

export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.searchParams.get("status") === "error") {
    return callbackResponse(
      { connected: false, error: "Kite login was not completed." },
      401,
    );
  }

  const requestToken = url.searchParams.get("request_token");
  const returnedState = url.searchParams.get("state");
  const storedState = getCookie(request, OAUTH_STATE_COOKIE);
  if (!matchesOAuthState(storedState, returnedState)) {
    return callbackResponse(
      { connected: false, error: "Login state validation failed. Start again from the app." },
      400,
    );
  }
  if (!requestToken || requestToken.length > 4096) {
    return callbackResponse(
      { connected: false, error: "Kite did not return a valid request token." },
      400,
    );
  }

  try {
    const { apiKey, apiSecret } = getKiteConfig();
    const accessToken = await exchangeRequestToken(apiKey, apiSecret, requestToken);
    await verifyAccessToken(apiKey, accessToken);
    await saveAccessToken(accessToken);

    return callbackResponse(
      {
        connected: true,
        message: "Kite is connected. The access token was saved locally and expires daily.",
      },
      200,
    );
  } catch (error) {
    if (error instanceof KiteConfigurationError) {
      return callbackResponse({ connected: false, error: error.message }, 503);
    }
    if (error instanceof KiteApiError) {
      return callbackResponse({ connected: false, error: error.message }, error.status);
    }
    throw error;
  }
}
