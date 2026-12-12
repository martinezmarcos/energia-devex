/**
 * The /koios proxy on Vercel (vercel.json rewrites /koios/* here), standing
 * in for the dev server's (vite.config.ts): Koios sends no CORS headers, so
 * the browser cannot call it directly. Same behaviour: forward the request,
 * and drop the empty `Authorization: Bearer` Mesh sends without a token,
 * which Koios refuses.
 */
export const config = { runtime: "edge" };

const network = process.env.VITE_NETWORK || "preprod";
const upstream = (process.env.VITE_KOIOS_URL || `https://${network}.koios.rest/api/v1`).replace(/\/+$/, "");

export default async function handler(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = (url.searchParams.get("path") ?? "").replace(/^\/+/, "");
  url.searchParams.delete("path");
  if (!/^[\w./-]*$/.test(path) || path.includes("..")) {
    return new Response("Bad Koios path", { status: 400 });
  }

  const headers = new Headers();
  for (const name of ["accept", "content-type", "prefer"]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const auth = request.headers.get("authorization");
  if (auth !== null && !/^Bearer\s*(undefined)?$/i.test(auth.trim())) headers.set("authorization", auth);

  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const answer = await fetch(`${upstream}/${path}${url.search}`, {
    method: request.method,
    headers,
    body: hasBody ? await request.arrayBuffer() : undefined,
  });

  // The body arrives decoded: its original encoding and length no longer apply.
  const out = new Headers(answer.headers);
  out.delete("content-encoding");
  out.delete("content-length");
  return new Response(answer.body, { status: answer.status, headers: out });
}
