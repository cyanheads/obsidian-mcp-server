# Security Utilities (`utils/security`)

```ts
import { sanitization, RateLimiter, IdGenerator, idGenerator, generateUUID, generateRequestContextId } from '@cyanheads/mcp-ts-core/utils';
```

---

## `sanitization`

Pre-constructed singleton of `Sanitization`. Tier 3 peer: `sanitize-html` (HTML handling only); URL and number validation are built in.

### Methods

| Method | Async | Peer dep | Signature |
|:-------|:------|:---------|:----------|
| `sanitizeHtml` | yes | `sanitize-html` | `(input, config?) -> Promise<string>` |
| `sanitizeString` | yes | `sanitize-html` (`'text'`, `'html'`, `'attribute'` contexts) | `(input, options?) -> Promise<string>` |
| `sanitizeUrl` | yes | none | `(input, allowedProtocols?) -> Promise<string>` |
| `sanitizeNumber` | yes | none | `(input, min?, max?) -> Promise<number>` |
| `sanitizePath` | **no** | Node.js only | `(input, options?) -> SanitizedPathInfo` |
| `sanitizeJson` | **no** | none | `<T>(input, maxSize?) -> T` |
| `sanitizeForLogging` | **no** | none | `(input) -> unknown` |
| `serializeForLogging` | **no** | none | `(value, maxBytes) -> { text: string; truncated: boolean }` |
| `getSensitivePinoFields` | **no** | none | `() -> string[]` |

### Option types

```ts
interface HtmlSanitizeConfig {
  allowedTags?: string[];
  allowedAttributes?: sanitizeHtml.IOptions['allowedAttributes'];
  preserveComments?: boolean;
  transformTags?: sanitizeHtml.IOptions['transformTags'];
}

interface SanitizeStringOptions {
  context?: 'text' | 'html' | 'attribute' | 'url' | 'javascript';  // default: 'text'
  allowedTags?: string[];          // only used when context: 'html'
  allowedAttributes?: Record<string, string[]>;  // only used when context: 'html'
}

interface PathSanitizeOptions {
  allowAbsolute?: boolean;  // default: false
  rootDir?: string;         // resolved via path.resolve before use
  toPosix?: boolean;        // normalize backslashes to /
}

interface SanitizedPathInfo {
  sanitizedPath: string;
  originalInput: string;
  wasAbsolute: boolean;
  convertedToRelative: boolean;
  optionsUsed: PathSanitizeOptions;
}
```

### Behavior notes

- `sanitizeHtml`: returns `''` for falsy input; `<a>` tags get `rel="noopener noreferrer"` by default
- `sanitizeString`: `'javascript'` context always throws `McpError(ValidationError)` — no JavaScript allowed
- `sanitizeUrl`: default protocols `['http', 'https']`; requires a host (domain, single-label name such as `localhost`, IPv4 dotted quad, or bracketed IPv6), so host-less schemes like `mailto:` never pass; rejects whitespace, `<`, `>`, and URLs over 2084 characters; always blocks `javascript:`, `data:`, `vbscript:`
- `sanitizeNumber`: string input must be a plain decimal — optional sign and fraction, no exponent (`1e5`) or separators (`1,000`)
- `sanitizePath`: **Node-only** — throws `McpError(InternalError)` in Workers. Throws `McpError(ValidationError)` on path traversal or null bytes.
- `sanitizeJson`: `maxSize` is bytes (UTF-8); uses `Buffer.byteLength` / `TextEncoder` / `string.length` fallback chain
- `sanitizeNumber`: `NaN`/`Infinity` always rejected; out-of-range values silently clamped with debug log
- `sanitizeForLogging`: deep clones via `structuredClone`; returns `'[Log Sanitization Failed]'` on clone error
- **Rejection reasons.** Every `ValidationError` carries `data.reason`, and a `data.recovery.hint` wherever the caller can change the input: `invalid_url` (`sanitizeUrl`; the hint names the allowed schemes), `invalid_path` / `path_traversal` / `absolute_path_disallowed` (`sanitizePath`), `invalid_json` / `json_too_large` (`sanitizeJson`; the latter names the byte cap), `invalid_number` (`sanitizeNumber`), and `unsupported_sanitize_context` (`sanitizeString`'s `'javascript'` context, which has no hint — it is a server-code choice)
- `serializeForLogging`: `sanitizeForLogging`, then `JSON.stringify`, then a cut to at most `maxBytes` UTF-8 bytes on a character boundary — redaction first, so a cut never keeps part of a secret. A truncated `text` is a prefix of the whole serialization and no longer valid JSON; `truncated` says so. Returns a string so a payload deeper than the logger's 16-level field depth is written whole, not cut to `'[MaxDepth]'`. A value `JSON.stringify` rejects (a `bigint`) yields `'[Log Serialization Failed]'`. Backs the failed-call payload record (`LOG_TOOL_FAILURE_PAYLOADS`)

### Sensitive fields

Pre-populated: `password`, `token`, `secret`, `apiKey`, `credential`, `jwt`, `ssn`, `cvv`, `authorization`, `cookie`, `clientsecret`, `client_secret`, `private_key`, `privatekey`.

A key is sensitive when some run of its adjacent words, joined, equals one of these names, case and separators ignored. Words are split at every character other than a letter or digit, at a lowercase letter followed by a capital, at the end of a run of capitals, and around each run of digits, and a trailing `keys` reads as `key`, so `apiKey`, `API_KEY`, `APIKey`, `x-api-key`, `api_keys`, `accessToken`, `upstream_private_key`, and `apiKey2` match, while `max_tokens`, `MAX_TOKENS`, `prompt_tokens`, and `tokenizer` do not. The plural of every name but `token` counts as a name too (`secrets`, `passwords`, `credentials`, `cookies`, `api_secrets`). `token` is the exception because `tokens` names a token count (`max_tokens`, `total_tokens`, `NUM_TOKENS`) far more often than a list of credentials, so `tokens` stays as written; a fixed set of credential-token lists is matched by name instead (`accessTokens`, `refresh_tokens`, `idTokens`, `bearer_tokens`, `sessionTokens`, `apiTokens`, `authTokens`, `oauthTokens`). A key with no separator or case change is one word, so a single word also matches when it ends with a name (`DBPASSWORD`, `accesstoken`, `XAPIKEY`) or ends in `key` with a name before that `key` (`AWSSECRETACCESSKEY`, `SECRETKEY`); a word that starts with a name or holds one in the middle does not (`PASSWORDLESS`, `MAXTOKENS`, `APIKEYID`). That leaves `PASSWORDHASH` and `PRIVATEKEYPEM` unredacted: a name followed by another word in one word can't be told from `PASSWORDLESS` without a dictionary — separate the words (`PASSWORD_HASH`) to have it redacted. The ending rule also means a short name added through `setSensitiveFields` (`key`) matches every word it ends (`monkey`). `sanitizeForLogging` and every log sink — the process log, `interactions.log`, the OTLP export, and the `ctx.log` mirror — use this one matcher.

Manage with `setSensitiveFields(fields)` (merges, deduped, lowercased; takes effect on every sink at once) and `getSensitiveFields()`. The correlation fields a log record's context supplies at its root — `requestId`, `sessionId`, `tenantId`, `traceId`, `spanId`, `timestamp`, `operation` — are never redacted. An added name matching one (`session_id`, `id`) still redacts a caller's own key of that name, and the same key on `interactions.log`, which carries no record context. `getSensitivePinoFields()` generates 3-depth pino `redact.paths` patterns from the current list, for a pino instance of your own; the framework logger does not use them.

### Usage

```ts
// HTML sanitization
const clean = await sanitization.sanitizeHtml(userHtml, {
  allowedTags: ['p', 'b', 'i', 'a'],
  allowedAttributes: { a: ['href'] },
});

// URL validation
const safeUrl = await sanitization.sanitizeUrl(userUrl, ['http', 'https', 'ftp']);

// Path sanitization (Node-only)
const info = sanitization.sanitizePath(userPath, { rootDir: '/app/data', allowAbsolute: false });
// info.sanitizedPath is safe to use in fs operations

// JSON with size limit
const data = sanitization.sanitizeJson<Config>(rawJson, 1024 * 1024); // 1MB max

// Logging redaction
const safe = sanitization.sanitizeForLogging({ password: 'secret', name: 'Alice' });
// { password: '[REDACTED]', name: 'Alice' }
```

Also exported: `sanitizeInputForLogging(input)` — convenience wrapper around `sanitization.sanitizeForLogging`.

---

## `RateLimiter`

In-process sliding window rate limiter with LRU eviction and OTEL span annotations.

### Constructor

```ts
new RateLimiter(config: AppConfig, logger: Logger)
```

Reads initial settings from `AppConfig`. Call `configure()` to override at runtime — including `maxTrackedKeys`, which is a memory ceiling and is enforced during that call rather than after subsequent key churn.

### Configuration

```ts
interface RateLimitConfig {
  maxRequests: number;            // required
  windowMs: number;               // required, in milliseconds
  cleanupInterval?: number;       // ms between expired entry purges
  maxTrackedKeys?: number;        // default 10,000; LRU eviction beyond this
  skipInDevelopment?: boolean;    // skips limiting when environment === 'development'
  errorMessage?: string;          // supports {waitTime} placeholder
  keyGenerator?: (identifier: string, context?: RequestContext) => string;
}
```

Defaults: `windowMs` 15 min, `maxRequests` 100, `cleanupInterval` 5 min, `maxTrackedKeys` 10,000.

### Methods

| Method | Signature | Notes |
|:-------|:----------|:------|
| `configure` | `(config: Partial<RateLimitConfig>) -> void` | Merges partial config; restarts cleanup timer if `cleanupInterval` changed. Lowering `maxTrackedKeys` below the current tracked-key count trims the map to the new cap synchronously, before the call returns — one pass, expired windows dropped before live entries, live entries taken in least-recently-used order, survivors keeping their counts and reset times. Raising it, or restating a value at or above the current size, trims nothing. |
| `check` | `(key, context?) -> void` | Throws `McpError(RateLimited)` with data `{ retryAfter, waitTimeSeconds, key, limit, windowMs }` when exceeded (`retryAfter` and `waitTimeSeconds` are both the seconds left in the window); annotates active OTEL span |
| `getStatus` | `(key) -> { current, limit, remaining, resetTime } \| null` | Does NOT apply `keyGenerator` — pass the already-resolved key |
| `getConfig` | `() -> RateLimitConfig` | Shallow copy of effective config |
| `reset` | `() -> void` | Clears all tracked entries (no per-key reset) |
| `dispose` | `() -> void` | Stops cleanup timer and clears all entries; call on shutdown |

### Usage

```ts
// In a service — check before expensive operation
rateLimiter.check(`api:${ctx.tenantId}`, ctx);

// Check status without consuming a request
const status = rateLimiter.getStatus('api:tenant-123');
if (status) {
  logger.info(`${status.remaining} requests left, resets at ${new Date(status.resetTime)}`);
}

// Runtime reconfiguration
rateLimiter.configure({ maxRequests: 200, windowMs: 60_000 });

// Cleanup on shutdown
rateLimiter.dispose();
```

---

## `IdGenerator` / `idGenerator`

Crypto-random ID generation via Web Crypto API (`crypto.getRandomValues`). Rejection sampling prevents modulo bias.

### Constructor

```ts
new IdGenerator(entityPrefixes?: EntityPrefixConfig)
```

`idGenerator` is the pre-constructed singleton (no prefixes registered by default).

### Configuration

```ts
interface EntityPrefixConfig {
  [key: string]: string;  // entityType -> prefix, e.g. { project: 'PROJ', task: 'TASK' }
}

interface IdGenerationOptions {
  charset?: string;    // default: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  length?: number;     // default: 6 (random part length)
  separator?: string;  // default: '_'
}
```

### Methods

| Method | Signature | Notes |
|:-------|:----------|:------|
| `generate` | `(prefix?, options?) -> string` | `PREFIX_XXXXXX` or just `XXXXXX` if no prefix |
| `generateForEntity` | `(entityType, options?) -> string` | Uses registered prefix; throws `McpError(ValidationError)` with `data.reason: 'unknown_entity_type'` if type unknown |
| `generateRandomString` | `(length?, charset?) -> string` | Raw random string; defaults: length 6, charset `A-Z0-9`. A charset outside 1–256 characters throws `ValidationError` with `data.reason: 'invalid_charset'` |
| `isValid` | `(id, entityType, options?) -> boolean` | Regex-validates format against prefix + separator + charset{length} |
| `getEntityType` | `(id, separator?) -> string` | Resolves entity type from prefix; throws `McpError(ValidationError)` — `data.reason: 'invalid_id_format'` when the ID has no `PREFIX<sep>` part, `'unknown_entity_type'` when the prefix is unregistered, each with a `recovery.hint` (the latter lists the registered prefixes) |
| `normalize` | `(id, separator?) -> string` | Canonical prefix casing + uppercase random part |
| `stripPrefix` | `(id, separator?) -> string` | Returns random part; returns original if separator not found |
| `setEntityPrefixes` | `(config) -> void` | Replaces all prefixes and rebuilds reverse lookup |
| `getEntityPrefixes` | `() -> EntityPrefixConfig` | Copy of current config |

### Standalone exports

| Export | Returns | Notes |
|:-------|:--------|:------|
| `generateUUID()` | `string` | `crypto.randomUUID()` — UUID v4 |
| `generateRequestContextId()` | `string` | `XXXXX-XXXXX` format (5+5 alphanumeric, hyphen-joined) |

### Usage

```ts
// Simple ID with prefix
const id = idGenerator.generate('PROJ'); // 'PROJ_A7K2M9'

// Entity-based generation
const gen = new IdGenerator({ project: 'PROJ', task: 'TASK' });
const taskId = gen.generateForEntity('task'); // 'TASK_X3B8P1'
const valid = gen.isValid('TASK_X3B8P1', 'task'); // true
const type = gen.getEntityType('TASK_X3B8P1'); // 'task'

// Raw random string
const token = idGenerator.generateRandomString(32); // 32-char alphanumeric

// UUIDs
const uuid = generateUUID(); // 'a1b2c3d4-e5f6-...'
```
