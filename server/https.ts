/**
 * Sends a visitor who typed http:// to the same page on https://. Only for the addresses in APP_ORIGIN that use https, so
 * local and Docker installs on plain http keep working.
 */
export function httpsRedirect(request: Request, env: Record<string, unknown>): Response | null {
  const url = new URL(request.url);
  if (url.protocol !== "http:") return null;
  url.protocol = "https:";
  const origins = String(env.APP_ORIGIN || "").split(",").map((s) => s.trim().replace(/\/$/, ""));
  return origins.includes(url.origin) ? new Response(null, { status: 308, headers: { Location: url.href } }) : null;
}
