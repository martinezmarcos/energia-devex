import { afterEach, describe, expect, it, vi } from "vitest";

import handler from "../api/koios";

// The /koios proxy on Vercel (../api/koios.ts), with Koios stubbed.

const lost = () => Promise.reject(new Error("Network connection lost."));
const ok = () => Promise.resolve(new Response("[1]", { status: 200 }));
const post = (path: string, body: string) =>
  new Request(`https://confi.site/api/koios?path=${path}`, { method: "POST", body });

afterEach(() => vi.unstubAllGlobals());

describe("the Koios proxy", () => {
  it("asks once more, with the same body, when the connection of a read is lost", async () => {
    const fetch = vi.fn().mockImplementationOnce(lost).mockImplementation(ok);
    vi.stubGlobal("fetch", fetch);
    const answer = await handler(post("address_info", '{"_addresses":[]}'));
    expect(answer.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]).toEqual(fetch.mock.calls[0]);
    expect(new TextDecoder().decode(fetch.mock.calls[1]![1].body)).toBe('{"_addresses":[]}');
  });

  it("gives up after the second loss", async () => {
    const fetch = vi.fn().mockImplementation(lost);
    vi.stubGlobal("fetch", fetch);
    await expect(handler(new Request("https://confi.site/api/koios?path=genesis"))).rejects.toThrow("lost");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("never sends a transaction twice", async () => {
    for (const path of ["submittx", "submittx/", "SubmitTx"]) {
      const fetch = vi.fn().mockImplementation(lost);
      vi.stubGlobal("fetch", fetch);
      await expect(handler(post(path, "84a4"))).rejects.toThrow("lost");
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("passes on an error Koios did answer", async () => {
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(new Response("busy", { status: 429 })));
    vi.stubGlobal("fetch", fetch);
    expect((await handler(new Request("https://confi.site/api/koios?path=tip"))).status).toBe(429);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
