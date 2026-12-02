# Gateway probe guide (P1-03)

This guide is for you, the owner of the IBM gateway key. The probe finds out what the gateway speaks, so the adapter in P1-04 is built from facts. The probe never guesses a model ID, and it never prints or stores your key.

## What you need

- Node 24 and the repo checked out (`pnpm install` already done).
- Your key in the local `.env` file as `IBM_GATEWAY_API_KEY=...`. The file is gitignored. Never paste the key into chat, a command line or a committed file.
- The other lines in `.env` can stay empty. The probe uses `https://api.servicesessentials.ibm.com/` unless `IBM_GATEWAY_BASE_URL` is set, and it looks for a Sonnet model ID unless `IBM_GATEWAY_MODEL` is set.

## Run it

From the repo root:

```bash
node --env-file=.env infrastructure/scripts/probe-gateway.mjs
```

`--env-file` makes Node read the key from `.env`, so it does not appear in your shell history or the process list.

Options (all optional):

| Option              | Meaning                                                                                       |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `--model <id>`      | Model ID to test. Use it if the gateway has no model list. Take the ID from the gateway docs. |
| `--out <directory>` | Where to write results. Default: `storage/gateway-probe/<time>/` (gitignored).                |
| `--timeout-ms <n>`  | Per-request timeout. Default: `IBM_GATEWAY_TIMEOUT_MS`, else 60000.                           |
| `--help`            | Show usage.                                                                                   |

## What it does

The probe runs in stages and stops early when a stage shows there is nothing more to learn.

1. **Discovery.** Four read-only `GET` requests: `/`, `/v1/models`, `/models` and `/openapi.json`. It takes the Sonnet ID from the gateway's own model list. If there is none and you gave no `--model`, it stops and tells you.
2. **Text.** One small request each to `/v1/chat/completions`, `/chat/completions`, `/v1/messages` and `/messages` (OpenAI-style, then Anthropic-style). It stops trying a style at the first path that answers. If neither style answers, it stops and the notes show what each path said.
3. **Capabilities, for each style that answered.** Streaming, a tool call and its result, two tool calls in one turn, structured output, image input (a 16 pixel red square the probe builds itself), an unknown model, and one request with a deliberately wrong key. The last two show the gateway's error format.

Cost: a style that answers takes 1 text request, 6 capability requests that reach the model (stream, tool call, tool result, two tools, structured output, image) and 2 error probes that the gateway should reject early. Each model call is a few hundred tokens at most. A style that does not answer costs at most 2 rejected requests.

The probe sends your key only to the base URL. It refuses plain `http://` for any host except your own machine, and it does not follow redirects, so the key cannot be forwarded elsewhere.

## What you get

The terminal prints a summary, and the same files are saved under `storage/gateway-probe/<time>/`:

- `summary.md`: the findings and a table with one row per request (path, status, timing, notes).
- `NN-<stage>.json`: the request (method, URL, redacted headers, body with long strings shortened) and the response metadata.
- `NN-<stage>.body.txt`: the raw response body.

Everything is redacted before it is written: your key in its raw, URL-encoded, base64 and JSON-escaped forms, bearer tokens, JWTs, email addresses and long opaque tokens. If a file still contained your key, the probe would refuse to write it. Redaction is a safety net and not a guarantee, so read the files before you share them (next section).

## Check before you share

1. Open `summary.md` and skim the findings.
2. Search the folder for anything that identifies you or your account. Gateway error bodies can carry account names, project IDs, request IDs or internal host names. Replace those by hand.
3. Share `summary.md` and, if I ask, individual `.json` or `.body.txt` files. Do not share anything outside that folder.
4. Do not commit the folder. I turn the reviewed samples into fixtures under version control.

## Reading the result

| What you see                                                            | What it means                                                                                                         |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `OpenAI-style answers at /...` or `Anthropic Messages-style answers at` | The protocol family. The ADR names which adapter to build.                                                            |
| `No Sonnet model ID found`                                              | The gateway has no model list. Run again with `--model <id>` from the gateway docs.                                   |
| `Neither protocol style answered`, with 401 or 403 on the text paths    | The path exists and the key was refused. Check the key, and ask how the gateway expects it.                           |
| `Neither protocol style answered`, with 404 on every path               | The gateway uses other paths. Send me `summary.md`. I will not guess paths, so I need its docs or an example request. |
| 400 or 422 on a text path                                               | The path exists and the body was refused. The response body in `NN-...body.txt` says why.                             |
| Timeouts or `ENOTFOUND`                                                 | You may need the VPN, or the base URL is wrong.                                                                       |
| 429                                                                     | Rate limited. Wait and run again, and note the `retry-after` header if present.                                       |

## If the probe cannot work out the protocol

A gateway with its own protocol will answer none of the candidate paths. Then the useful input is a working example request: a `curl` command from the gateway docs with the key replaced by `$IBM_GATEWAY_API_KEY`. Send me that, and I will adjust the probe or write the adapter from it.

## After the probe

1. You send me `summary.md` (reviewed) and any sample files I ask for.
2. I save sanitized samples as fixtures, write `docs/adr/0007-ibm-gateway-contract.md`, name the adapter family and fill in `docs/05_MODEL_PROVIDER_LAYER.md` section 5.5.
3. P1-04 starts from that ADR. The shared conformance suite (ADR-0006) then runs against a mock built from the fixtures.

## Extras and live checks (P1-07)

`--extras` and `--extras-only` send a few more tiny requests that keep the raw wire samples the adapter hides (a streamed tool call, `stream_options.include_usage`, tool history without tools, a nested strict schema, a client-side abort). They are described, with the other live checks and a safe run order, in [live-checks.md](live-checks.md). The real gateway has not been called by that tooling yet.

## Maintenance notes

- Code: `infrastructure/scripts/probe-gateway.mjs` (CLI) and `infrastructure/scripts/probe-gateway/` (modules and tests). It has no dependencies. The tests run with `pnpm test`, against a local mock gateway and a made-up key.
- The candidate paths and request shapes in `probe-gateway/styles.mjs` follow the public OpenAI and Anthropic APIs. They are probes, and not claims about the IBM gateway.
