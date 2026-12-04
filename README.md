<div align="center">
  <img src="./public/the_african_places.svg" alt="The African Places API" width="180" />
  <h1>The African Places API</h1>
  <p>Search, discover and query places across Africa.</p>
</div>

The African Places API is a Node.js, Express, TypeScript and MongoDB service powering [theafricanplaces.com](https://theafricanplaces.com).

## Features

- Full-text place search with a bounded regex fallback.
- Prefix autocomplete.
- Nearby place discovery using MongoDB geospatial indexes.
- Single and bulk place imports.
- Optional Upstash Redis caching for public GET requests.
- JWT authentication and persistent, hashed API keys for write operations.
- Health/readiness endpoints, structured request IDs, security headers, rate limits and graceful shutdown.

## Stack

- Node.js 22+
- Express 4
- TypeScript
- MongoDB / Mongoose
- Upstash Redis REST (optional)
- Sentry (optional)

## Local development

1. Install Node.js 22 or later.
2. Install dependencies: `npm install`.
3. Copy `.env.example` to `.env` and configure the required values.
4. Start the development server: `npm run dev`.

Required environment variables:

```env
NODE_ENV=development
PORT=8000
DB_URI=mongodb+srv://...
DB_NAME=data
JWT_SECRET=<at-least-32-random-characters>
```

Generate a secret with `openssl rand -base64 48`. Never commit real credentials.

Optional configuration:

```env
CORS_ORIGINS=https://theafricanplaces.com,https://www.theafricanplaces.com
TRUST_PROXY=1
SENTRY_DSN=
UPSTASH_REDIS_REST_URL=
UPSTASH_REDIS_REST_TOKEN=
```

Set `TRUST_PROXY` to the exact number of trusted proxy hops for your hosting platform. Do not blindly enable trust for arbitrary proxies. Set `CORS_ORIGINS` to the exact browser origins that should call the API. With no origins configured, browser cross-origin access is disabled.

## Production build

```bash
npm install
npm run typecheck
npm run build
npm start
```

The compiled application starts from `dist/index.js`. The application requires `DB_URI` and a strong `JWT_SECRET` at startup.

## Docker

```bash
docker build -t african-places-api .
docker run --env-file .env -p 8000:8000 african-places-api
```

The container runs as the unprivileged Node user and includes a liveness health check.

## Health endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /health/live` | Process liveness |
| `GET /health/ready` | Readiness; returns 503 when MongoDB is disconnected |

Use `/health/live` for container liveness and `/health/ready` for load-balancer readiness.

## API routes

| Method | Endpoint | Description | Authentication |
| --- | --- | --- | --- |
| GET | `/api/places` | List up to 100 places | Public |
| GET | `/api/places/search?q=...` | Search places | Public |
| GET | `/api/places/autocomplete?q=...` | Autocomplete | Public |
| GET | `/api/places/nearby?lat=...&lon=...&radius=5` | Nearby places | Public |
| GET | `/api/places/:id` | Get one place | Public |
| POST | `/api/auth/register` | Register | Public, rate limited |
| POST | `/api/auth/login` | Login | Public, rate limited |
| GET | `/api/auth/profile` | Current profile | Bearer token |
| POST | `/api/auth/api-key` | Generate API key (maximum 10 active keys) | Bearer token |
| POST | `/api/auth/api-key/revoke` | Revoke an API key | Bearer token |
| POST | `/api/places` | Create place | Bearer token or API key |
| POST | `/api/places/bulk` | Bulk import (max 5,000 records) | Bearer token or API key |

New accounts require a valid email, a name between 2 and 100 characters, and a password between 12 and 128 characters. API keys are returned once at creation and stored as SHA-256 hashes; keep the plaintext key secure. You can revoke one with `POST /api/auth/api-key/revoke` and a JSON body containing the key. Keys are limited to 10 active keys per account.

Example authenticated write:

```bash
curl -X POST https://api.theafricanplaces.com/api/places \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_JWT" \
  -d '{"lat":5.6037,"lon":-0.1870,"name":"Accra"}'
```

Or use `X-API-Key: YOUR_API_KEY` instead of the bearer header.

## Multi-layer caching (L1 + L2)

Public read endpoints use a two-tier cache:

- **L1 — process memory:** bounded LRU cache for hot responses. It avoids a network round trip to Redis for repeated requests handled by the same Node.js instance.
- **L2 — Upstash Redis:** shared cache across application instances, using versioned keys so successful place writes invalidate prior generations.
- **MongoDB — origin:** remains the source of truth and is queried on cache misses or cache failures.

Configure both variables to enable the shared L2 cache:

```env
UPSTASH_REDIS_REST_URL=https://your-database.upstash.io
UPSTASH_REDIS_REST_TOKEN=your-token
```

Both values are optional. Without them, the API continues to use MongoDB and can still serve bounded process-local cached responses already populated while Redis was available.

### Default route TTLs

| Public GET endpoint | Redis TTL | L1 fresh window |
| --- | ---: | ---: |
| `/api/places` | 10 minutes | Up to 20 seconds |
| `/api/places/search` | 5 minutes | Up to 20 seconds |
| `/api/places/autocomplete` | 5 minutes | Up to 20 seconds |
| `/api/places/nearby` | 3 minutes | Up to 20 seconds |
| `/api/places/:id` | 15 minutes | Up to 20 seconds |

L1 is bounded by default to 2,000 entries and 32 MiB. Individual cached responses are capped at 512 KiB. Least-recently-used entries are evicted when the memory budget is reached. These defaults can be tuned with:

| Environment variable | Default | Purpose |
| --- | ---: | --- |
| `CACHE_REDIS_TIMEOUT_MS` | `250` | Redis operation timeout |
| `CACHE_L1_TTL_MS` | `20000` | Maximum local fresh lifetime |
| `CACHE_L1_STALE_IF_ERROR_MS` | `120000` | Additional stale window during cache outages |
| `CACHE_L1_MAX_ENTRIES` | `2000` | Maximum local entries |
| `CACHE_L1_MAX_BYTES` | `33554432` | Maximum local cache memory budget |
| `CACHE_MAX_ENTRY_BYTES` | `524288` | Maximum serialized response size |
| `CACHE_VERSION_CACHE_MS` | `1500` | Local cache of the shared invalidation generation |

### Cache safety and failure behavior

- Only public GET requests are cached. Requests with `Authorization`, `X-API-Key` or `Cookie` headers bypass both tiers.
- Query parameters are sorted before hashing, so equivalent query strings share a cache key.
- Cache keys include a versioned namespace. Successful creates and bulk writes advance the shared generation and clear the current process's L1 cache.
- A short local generation cache reduces Redis calls on hot traffic. Other instances may observe a write invalidation after this small generation-cache window.
- Responses with non-2xx status, `Set-Cookie`, or `Cache-Control: private/no-store` are not stored.
- Malformed Redis entries are ignored. Redis initialization, version lookup, reads, writes and invalidation are bounded and fail open.
- During Redis outages, fresh or recently stale L1 entries can be served; otherwise the request falls through to MongoDB.
- Redis writes are detached from the HTTP response path. Cache write failures never delay a successful origin response.
- `X-Cache` reports `HIT`, `MISS`, `BYPASS` or `STALE`; `X-Cache-Tier` identifies memory, Redis or origin where applicable.

This is a best-effort cache, not a replacement for MongoDB or a durable source of truth. The process-local L1 cache is not shared between replicas and is cleared on process restart. Use the Redis tier for cross-instance reuse. Cache invalidation is generation-based rather than scanning/deleting keys, so old generations expire naturally through their TTLs.

For high traffic, tune TTLs and memory budgets using real request distributions and instance memory limits. Do not increase L1 limits blindly on small containers. Monitor Redis usage and provider quotas; the local L1 tier is specifically intended to reduce repeated Redis reads for hot keys.

## MongoDB indexes

The place model defines a 2dsphere index for nearby queries, a weighted text index for search, and supporting coordinate/name indexes. Ensure indexes are built in the production database before relying on geospatial and full-text search. Review index builds on large collections during a planned maintenance window.

## Operations and security

- Helmet security headers and gzip compression are enabled.
- JSON bodies are limited to 2 MB; URL-encoded bodies to 256 KB.
- Place search terms are bounded and regex metacharacters are escaped.
- Nearby queries validate coordinate ranges and cap radius at 100 km.
- Database queries have execution time limits and bounded result counts.
- Authentication endpoints and the places API have rate limits.
- Errors return a request ID and generic production messages; internal exceptions are sent to Sentry when configured.
- SIGTERM and SIGINT trigger graceful HTTP, MongoDB and Sentry shutdown.
- Configure MongoDB network access, database users and least-privilege permissions in the database provider.

The in-memory rate-limit store is process-local. For multi-instance deployments, configure a shared rate-limit store before relying on rate limits as a global abuse-control boundary.

## CI

GitHub Actions runs TypeScript typechecking and the production build for pushes and pull requests.

## Contributing

1. Create a feature branch.
2. Make focused changes.
3. Run `npm run typecheck` and `npm run build`.
4. Open a pull request.

## License

MIT
