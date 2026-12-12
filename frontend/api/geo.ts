/**
 * The visitor's country, as Vercel reads it from their IP (the
 * x-vercel-ip-country header, an ISO 3166-1 alpha-2 code). The app uses it once,
 * on the first visit, to pick its language. Nothing about the visitor is kept,
 * and no outside service is called.
 */
export const config = { runtime: "edge" };

export default function handler(request: Request): Response {
  const country = (request.headers.get("x-vercel-ip-country") ?? "").toUpperCase();
  return new Response(JSON.stringify({ country: /^[A-Z]{2}$/.test(country) ? country : "" }), {
    headers: { "content-type": "application/json", "cache-control": "private, no-store" },
  });
}
