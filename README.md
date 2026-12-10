# opencode-proxy-provider

OpenCode v2 plugin that routes **selected providers' model requests** through per-provider HTTP/HTTPS proxies using Bun's native `fetch({ proxy })`.

- Cross-platform: Windows, macOS, Linux (zero external binaries, no `openssl`).
- Native `http.request` short-circuit: no local gateway port, no `baseURL` rewriting, full compatibility with `google-ai-plan`, `openai`, `anthropic`, etc.
- Streaming-safe: disables Bun's 5-minute idle timeout (`timeout: false`) so OpenCode's own header/chunk timeouts apply.

## Configuration

Add the plugin directory to `~/.config/opencode/opencode.json` (or project `opencode.json`):

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-proxy-provider",
      "options": {
        "providers": {
          // Shorthand: proxy URL (supports http://user:pass@host:port)
          "google-ai-plan": "http://192.168.5.13:37890",

          // Full object form
          "openai": {
            "proxy": "https://proxy.example.com:8443",
            "headers": {
              "Proxy-Authorization": "Bearer ..."
            },
            "respectNoProxy": false,
            "forceHttpTransport": true
          }
        }
      }
    }
  ]
}
```

### Options

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `providers.<id>` | `string \| object` | — | HTTP/HTTPS proxy URL or detailed rule for `<id>` |
| `proxy` | `string` | required | `http://` or `https://` proxy URL |
| `headers` | `Record<string, string>` | — | Extra headers sent to the proxy (e.g. `Proxy-Authorization`) |
| `respectNoProxy` | `boolean` | `false` | Whether to obey `NO_PROXY` / `no_proxy` env vars |
| `forceHttpTransport` | `boolean` | `true` | Forces `settings.transport = "http"` so WebSocket-default providers (`openai`, `azure`, `xai`) go through `http.request` |

## Development

```bash
bun install
bun run typecheck
bun test
```
