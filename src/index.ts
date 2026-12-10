import { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { parseConfig, redactProxyUrl, type ProviderProxyRule } from "./config.js"

type BunProxyOption = {
  url: string
  headers?: Record<string, string>
  respectNoProxy?: boolean
}

type ProxyFetchInit = RequestInit & {
  proxy: BunProxyOption
  timeout: false
}

export function buildFetchInit(
  rule: ProviderProxyRule,
  signal: AbortSignal,
  requestSignal?: AbortSignal,
): ProxyFetchInit {
  const combinedSignal =
    requestSignal && requestSignal !== signal ? AbortSignal.any([signal, requestSignal]) : signal
  const proxy: BunProxyOption = {
    url: rule.url,
    respectNoProxy: rule.respectNoProxy,
    ...(rule.headers ? { headers: { ...rule.headers } } : {}),
  }
  return {
    proxy,
    // Disable Bun's 5-minute idle timeout so OpenCode's per-provider header/chunk timeouts apply.
    timeout: false,
    signal: combinedSignal,
  }
}

export function sendThroughProxy(
  request: Request,
  rule: ProviderProxyRule,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Effect.Effect<Response, Error> {
  return Effect.tryPromise({
    try: (signal) => fetchImpl(request.clone(), buildFetchInit(rule, signal, request.signal)),
    catch: (cause) =>
      cause instanceof Error ? cause : new Error(typeof cause === "string" ? cause : String(cause)),
  })
}

export default Plugin.define({
  id: "opencode-proxy-provider",
  effect: Effect.fn(function* (ctx) {
    const routes = parseConfig(ctx.options)
    if (routes.size === 0) return

    yield* ctx.provider.transform((editor) => {
      for (const [providerID, rule] of routes) {
        if (!rule.forceHttpTransport || !editor.get(providerID)) continue
        editor.update(providerID, (provider) => {
          provider.settings = {
            ...provider.settings,
            transport: "http",
          }
        })
      }
    })

    for (const [providerID, rule] of routes) {
      yield* ctx.session.hook(
        "http.request",
        Effect.fn(function* (event) {
          if (event.response) return
          const response = yield* sendThroughProxy(event.request, rule).pipe(
            Effect.catch((error) =>
              Effect.succeed(
                Response.json(
                  {
                    error: {
                      message: `Proxy request for provider "${providerID}" via ${redactProxyUrl(rule.url)} failed: ${error.message}`,
                    },
                  },
                  { status: 503 },
                ),
              ),
            ),
          )
          event.response = response
        }),
        { providerID },
      )
    }
  }),
})
