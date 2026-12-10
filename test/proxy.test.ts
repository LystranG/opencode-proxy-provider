import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { parseConfig, redactProxyUrl } from "../src/config.js"
import plugin, { sendThroughProxy } from "../src/index.js"

describe("parseConfig", () => {
  test("returns empty map when options or providers are omitted", () => {
    expect(parseConfig(undefined).size).toBe(0)
    expect(parseConfig({}).size).toBe(0)
  })

  test("parses string shorthand and full object rules", () => {
    const cfg = parseConfig({
      providers: {
        "google-ai-plan": "http://192.168.5.13:37890",
        openai: {
          proxy: "https://user:secret@proxy.example.com:8443",
          headers: { "X-Proxy-Tag": "corp" },
          respectNoProxy: true,
          forceHttpTransport: false,
        },
      },
    })

    expect(cfg.get("google-ai-plan")).toEqual({
      url: "http://192.168.5.13:37890/",
      respectNoProxy: false,
      forceHttpTransport: true,
    })
    expect(cfg.get("openai")).toEqual({
      url: "https://user:secret@proxy.example.com:8443/",
      headers: { "X-Proxy-Tag": "corp" },
      respectNoProxy: true,
      forceHttpTransport: false,
    })
  })

  test("rejects unsupported schemes and invalid shapes", () => {
    expect(() => parseConfig("bad")).toThrow(/options must be an object/)
    expect(() => parseConfig({ providers: [] })).toThrow(/options\.providers must be an object/)
    expect(() => parseConfig({ providers: { a: "socks5://127.0.0.1:1080" } })).toThrow(
      /unsupported protocol "socks5:"/,
    )
    expect(() => parseConfig({ providers: { a: "not-a-url" } })).toThrow(/invalid proxy URL/)
    expect(() => parseConfig({ providers: { a: { proxy: "" } } })).toThrow(/non-empty string/)
    expect(() =>
      parseConfig({ providers: { a: { proxy: "http://127.0.0.1:8080", headers: { k: 123 } } } }),
    ).toThrow(/must be a string/)
  })

  test("redacts credentials from proxy URLs", () => {
    expect(redactProxyUrl("http://alice:s3cr3t@192.168.5.13:37890/")).toBe(
      "http://192.168.5.13:37890",
    )
  })
})

describe("sendThroughProxy & plugin hooks", () => {
  test("routes POST + SSE streaming through an HTTP proxy and keeps original request body unread", async () => {
    const receivedProxyHeaders: Array<string | null> = []
    const receivedUpstreamPaths: string[] = []
    const receivedAuthHeaders: Array<string | null> = []

    const upstream = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        receivedUpstreamPaths.push(url.pathname)
        receivedAuthHeaders.push(req.headers.get("authorization"))
        const body = await req.text()
        const stream = new ReadableStream({
          async start(controller) {
            const enc = new TextEncoder()
            controller.enqueue(enc.encode(`data: echo:${body}\n\n`))
            await Bun.sleep(20)
            controller.enqueue(enc.encode("data: [DONE]\n\n"))
            controller.close()
          },
        })
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })
      },
    })

    // Minimal HTTP forward proxy for plain HTTP upstream targets
    const proxy = Bun.serve({
      port: 0,
      async fetch(req) {
        receivedProxyHeaders.push(req.headers.get("proxy-authorization"))
        const headers = new Headers(req.headers)
        headers.delete("proxy-authorization")
        return fetch(req.url, {
          method: req.method,
          headers,
          body: req.body,
        })
      },
    })

    try {
      const rule = parseConfig({
        providers: {
          "google-ai-plan": {
            proxy: `http://127.0.0.1:${proxy.port}`,
            headers: { "Proxy-Authorization": "Basic dGVzdDp0ZXN0" },
          },
        },
      }).get("google-ai-plan")!

      const req = new Request(`http://127.0.0.1:${upstream.port}/v1beta/interactions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer tok_123",
        },
        body: JSON.stringify({ prompt: "hello" }),
      })

      const res = await Effect.runPromise(sendThroughProxy(req, rule))
      expect(req.bodyUsed).toBe(false)
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('data: echo:{"prompt":"hello"}\n\ndata: [DONE]\n\n')
      expect(receivedProxyHeaders).toEqual(["Basic dGVzdDp0ZXN0"])
      expect(receivedUpstreamPaths).toEqual(["/v1beta/interactions"])
      expect(receivedAuthHeaders).toEqual(["Bearer tok_123"])
    } finally {
      proxy.stop(true)
      upstream.stop(true)
    }
  })

  test("coexists with google-ai-plan rewrite, forces http transport, and redacts proxy errors", async () => {
    const proxiedUrls: string[] = []
    const proxiedAuths: Array<string | null> = []

    const upstream = Bun.serve({
      port: 0,
      fetch(req) {
        proxiedUrls.push(new URL(req.url).pathname)
        proxiedAuths.push(req.headers.get("authorization"))
        return Response.json({ ok: true })
      },
    })

    const proxy = Bun.serve({
      port: 0,
      fetch(req) {
        return fetch(req.url, { method: req.method, headers: req.headers, body: req.body })
      },
    })

    try {
      const providers = new Map<string, { settings: Record<string, unknown> }>([
        ["google-ai-plan", { settings: { baseURL: `http://127.0.0.1:${upstream.port}/v1beta` } }],
        ["openai", { settings: { transport: "websocket" } }],
        ["anthropic", { settings: { transport: "websocket" } }],
      ])
      const hooks: Array<{
        providerID?: string
        fn: (event: { request: Request; response?: Response }) => Effect.Effect<void>
      }> = []

      const mockCtx = {
        options: {
          providers: {
            "google-ai-plan": `http://127.0.0.1:${proxy.port}`,
            openai: { proxy: "http://alice:topsecret@127.0.0.1:1", forceHttpTransport: true },
          },
        },
        provider: {
          transform(cb: (editor: unknown) => void) {
            cb({
              get: (id: string) => providers.get(id),
              update: (id: string, fn: (p: { settings: Record<string, unknown> }) => void) => {
                const p = providers.get(id)
                if (p) fn(p)
              },
            })
            return Effect.void
          },
        },
        session: {
          hook(
            _name: string,
            fn: (event: { request: Request; response?: Response }) => Effect.Effect<void>,
            filter?: { providerID?: string },
          ) {
            hooks.push({ providerID: filter?.providerID, fn })
            return Effect.void
          },
        },
      }

      await Effect.runPromise(Effect.scoped(plugin.effect(mockCtx as never)))

      // transport forced only for configured providers
      expect(providers.get("google-ai-plan")?.settings.transport).toBe("http")
      expect(providers.get("openai")?.settings.transport).toBe("http")
      expect(providers.get("anthropic")?.settings.transport).toBe("websocket")

      // Simulate GoogleAIPlanPlugin rewriting request first, then our hook sending via proxy
      const event: { request: Request; response?: Response } = {
        request: new Request(`http://127.0.0.1:${upstream.port}/v1beta/interactions`, {
          method: "POST",
          headers: { "x-goog-api-key": "oauth_access_token" },
          body: "{}",
        }),
      }
      const rewrittenUrl = new URL(event.request.url)
      rewrittenUrl.pathname = rewrittenUrl.pathname.replace(
        /\/interactions$/,
        "/interactions:createPerUserQuota",
      )
      const rewritten = new Request(rewrittenUrl.toString(), event.request)
      rewritten.headers.delete("x-goog-api-key")
      rewritten.headers.set("authorization", "Bearer oauth_access_token")
      event.request = rewritten

      const googleHook = hooks.find((h) => h.providerID === "google-ai-plan")!
      await Effect.runPromise(googleHook.fn(event))

      expect(event.response?.status).toBe(200)
      expect(await event.response?.json()).toEqual({ ok: true })
      expect(proxiedUrls).toEqual(["/v1beta/interactions:createPerUserQuota"])
      expect(proxiedAuths).toEqual(["Bearer oauth_access_token"])

      // Unreachable proxy returns 503 with credentials redacted
      const failEvent: { request: Request; response?: Response } = {
        request: new Request("https://api.openai.com/v1/responses", { method: "POST", body: "{}" }),
      }
      const openaiHook = hooks.find((h) => h.providerID === "openai")!
      await Effect.runPromise(openaiHook.fn(failEvent))

      expect(failEvent.response?.status).toBe(503)
      const body = (await failEvent.response?.json()) as { error: { message: string } }
      expect(body.error.message).toContain("http://127.0.0.1:1")
      expect(body.error.message).not.toContain("topsecret")
      expect(body.error.message).not.toContain("alice")
    } finally {
      proxy.stop(true)
      upstream.stop(true)
    }
  })

  test("propagates AbortSignal cancellation on in-flight proxied requests", async () => {
    const upstream = Bun.serve({
      port: 0,
      fetch() {
        return new Promise(() => {
          // Never resolves — simulates a stalled upstream
        })
      },
    })
    const proxy = Bun.serve({
      port: 0,
      fetch(req) {
        return fetch(req.url, { method: req.method, headers: req.headers, signal: req.signal })
      },
    })

    try {
      const rule = parseConfig({
        providers: { test: `http://127.0.0.1:${proxy.port}` },
      }).get("test")!
      const ac = new AbortController()
      const req = new Request(`http://127.0.0.1:${upstream.port}/slow`, { signal: ac.signal })
      setTimeout(() => ac.abort(new Error("user cancelled")), 30)

      await expect(Effect.runPromise(sendThroughProxy(req, rule))).rejects.toThrow()
    } finally {
      proxy.stop(true)
      upstream.stop(true)
    }
  })
})
