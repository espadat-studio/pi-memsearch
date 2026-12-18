# Honor `[plugins.pi.summarize]` with the official meanings, diverging only where pi can't follow

[Issue #60](https://github.com/espadat-studio/pi-memsearch/issues/60): memsearch v0.4.28 added a `[plugins.pi]` config namespace, owned by the official `@zilliz/memsearch-pi` plugin. Its `summarize` table configures distillation. Until then pi-memsearch configured distillation only through `PI_MEMSEARCH_CAPTURE_MODEL`, so a user coming from the official plugin found their `[plugins.pi.summarize]` silently ignored. ADR 0001 applies: config written in memsearch's own file for "pi" is mesh config, so pi reads it.

pi reads `[plugins.pi]` once per process and project directory, via `config list --json-output --default-collection <derived>`. It honors the `summarize` keys with the official meanings: `enabled = false` writes no entry, `model` picks the distillation model, and a named `provider` routes distillation through `memsearch summarize --plugin pi`. `PI_MEMSEARCH_*` env vars win on conflict. A set `PI_MEMSEARCH_CAPTURE_MODEL` keeps distillation native, whatever `provider` names. The `MEMSEARCH_SPEC` floor rises to `>=0.4.28` instead of probing, as in ADR 0008.

`enabled = false` is a second user veto beside `PI_MEMSEARCH_CAPTURE=off`, amending ADR 0002's single veto. Either one turns automatic capture off.

The config read needs memsearch, so with the backend unavailable capture writes the diagnostic marker instead of a native distillation. The anchor still lands, so the exchange stays recoverable through L3 recall.

Three divergences are deliberate. Do not "restore parity" on any of them:

- **No fallback.** If the config read fails, the managed `summarize` call fails, or a configured `model` is missing, that capture writes the `distillation failed:` diagnostic marker. The official plugin falls back to defaults or to the session model. That hides misconfiguration behind entries that look fine, and pi fails fast instead.
- **Empty `model` keeps pi's default.** Empty means "the plugin's default". For pi that is the cheapest model of the session provider, not the session model the official plugin uses.
- **`max_input_chars` is not honored.** `config list` returns resolved values, so it always reports `8000`, whether or not a user set it. Honoring it would cut pi's 80k-character exchange window to 8k for everyone, without saying so. It can come back once pi can detect keys that were set explicitly.

Not honored, and out of scope here: `memory_dir` (store resolution is ADR 0007's), `context_injection` and `index.*` (other mechanisms), and `capture.*` (tracked separately).
