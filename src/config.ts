export interface ProviderProxyRule {
  readonly url: string
  readonly headers?: Readonly<Record<string, string>>
  readonly respectNoProxy: boolean
  readonly forceHttpTransport: boolean
}

export type ProxyConfig = ReadonlyMap<string, ProviderProxyRule>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function validateProxyUrl(providerID: string, raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`opencode-proxy-provider: provider "${providerID}" has an invalid proxy URL`)
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `opencode-proxy-provider: provider "${providerID}" uses unsupported protocol "${parsed.protocol}" (only http: and https: are supported)`,
    )
  }
  return parsed.toString()
}

export function redactProxyUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.username || parsed.password) {
      parsed.username = ""
      parsed.password = ""
    }
    return parsed.origin
  } catch {
    return "<invalid-proxy-url>"
  }
}

export function parseConfig(raw: unknown): ProxyConfig {
  const routes = new Map<string, ProviderProxyRule>()
  if (raw === undefined || raw === null) return routes
  if (!isRecord(raw)) {
    throw new Error(`opencode-proxy-provider: options must be an object, got ${typeof raw}`)
  }

  const providers = raw.providers
  if (providers === undefined) return routes
  if (!isRecord(providers)) {
    throw new Error("opencode-proxy-provider: options.providers must be an object")
  }

  for (const [providerID, entry] of Object.entries(providers)) {
    if (typeof entry === "string") {
      routes.set(providerID, {
        url: validateProxyUrl(providerID, entry),
        respectNoProxy: false,
        forceHttpTransport: true,
      })
      continue
    }

    if (!isRecord(entry)) {
      throw new Error(
        `opencode-proxy-provider: provider "${providerID}" must be a proxy URL string or config object`,
      )
    }

    if (typeof entry.proxy !== "string" || entry.proxy.length === 0) {
      throw new Error(
        `opencode-proxy-provider: provider "${providerID}" requires a non-empty string "proxy"`,
      )
    }

    let headers: Record<string, string> | undefined
    if (entry.headers !== undefined) {
      if (!isRecord(entry.headers)) {
        throw new Error(`opencode-proxy-provider: provider "${providerID}".headers must be an object`)
      }
      headers = {}
      for (const [k, v] of Object.entries(entry.headers)) {
        if (typeof v !== "string") {
          throw new Error(
            `opencode-proxy-provider: provider "${providerID}".headers["${k}"] must be a string`,
          )
        }
        headers[k] = v
      }
    }

    if (entry.respectNoProxy !== undefined && typeof entry.respectNoProxy !== "boolean") {
      throw new Error(
        `opencode-proxy-provider: provider "${providerID}".respectNoProxy must be a boolean`,
      )
    }

    if (entry.forceHttpTransport !== undefined && typeof entry.forceHttpTransport !== "boolean") {
      throw new Error(
        `opencode-proxy-provider: provider "${providerID}".forceHttpTransport must be a boolean`,
      )
    }

    routes.set(providerID, {
      url: validateProxyUrl(providerID, entry.proxy),
      headers,
      respectNoProxy: entry.respectNoProxy ?? false,
      forceHttpTransport: entry.forceHttpTransport ?? true,
    })
  }

  return routes
}
