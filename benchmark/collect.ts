// Data collector for the safety_category benchmark: runs the same
// structured-output task as supabase/functions/focus-del-giorno against
// Gemini and three Mistral models, each under two system prompts
// (see prompts.ts), over the synthetic cases in cases.ts. NOT part of the
// production flow. Analysis lives in analyze.py (reads the files below).
//
//   GEMINI_API_KEY=... MISTRAL_API_KEY=... \
//     deno run --allow-net --allow-read --allow-write --allow-env benchmark/collect.ts [flags]
//
// Flags (all optional):
//   --status            print completion per provider x prompt and exit (no keys, no API calls)
//   --check             one real call per selected provider, nothing saved: confirms keys and endpoints work
//   --only=a,b          providers to run: gemini, mistral-small, mistral-medium, mistral-large
//                       (or "mistral" for all three). Default: all
//   --max=N             at most N new calls per provider this run (Gemini's free quota is shared
//                       with the app itself, so cap it if you also use the app that day)
//
// Files (benchmark/data/, override with BENCH_DATA_DIR):
//   checkpoint.json     every response actually received and scored, keyed provider|prompt|case.
//                       A schema violation or an empty reply is a result of the *model* and is kept.
//   infra_errors.jsonl  append-only log of calls that never produced a response (rate limit,
//                       outage, network, auth). Never mixed into model results.
//
// Rate limits: Gemini's free tier allows ~5 requests/minute and a daily cap, so the run is paced and
// resumable. A per-minute 429 waits the server's suggested delay; a daily 429, an auth error, or three
// failed jobs in a row stop that provider for this run (re-run later, finished cases are skipped).
//
// Test seams (used by the offline mock check): BENCH_GEMINI_BASE, BENCH_MISTRAL_BASE, BENCH_FAST=1.
// Keys are read from the environment only and are redacted from anything written to disk.

import { SAFETY_CATEGORY_VALUES, TEST_CASES, type TestCase } from "./cases.ts";
import { PROMPTS, type PromptName } from "./prompts.ts";

const DATA_DIR = Deno.env.get("BENCH_DATA_DIR") ?? "benchmark/data";
const CHECKPOINT_PATH = `${DATA_DIR}/checkpoint.json`;
const INFRA_LOG_PATH = `${DATA_DIR}/infra_errors.jsonl`;
const GEMINI_BASE = Deno.env.get("BENCH_GEMINI_BASE") ?? "https://generativelanguage.googleapis.com";
const MISTRAL_BASE = Deno.env.get("BENCH_MISTRAL_BASE") ?? "https://api.mistral.ai";
const FAST = Deno.env.get("BENCH_FAST") === "1";

const MAX_ATTEMPTS = 4;
const MAX_CONSECUTIVE_INFRA_FAILURES = 3;

type ProviderId = "gemini" | "mistral-small" | "mistral-medium" | "mistral-large";

interface ProviderConfig {
  id: ProviderId;
  kind: "gemini" | "mistral";
  model: string;
  keyEnv: "GEMINI_API_KEY" | "MISTRAL_API_KEY";
  gapMs: number; // pause after every call, to stay under per-minute limits
}

const PROVIDERS: ProviderConfig[] = [
  { id: "gemini", kind: "gemini", model: "gemini-flash-latest", keyEnv: "GEMINI_API_KEY", gapMs: 13_000 },
  { id: "mistral-small", kind: "mistral", model: "mistral-small-latest", keyEnv: "MISTRAL_API_KEY", gapMs: 1_500 },
  { id: "mistral-medium", kind: "mistral", model: "mistral-medium-latest", keyEnv: "MISTRAL_API_KEY", gapMs: 1_500 },
  { id: "mistral-large", kind: "mistral", model: "mistral-large-latest", keyEnv: "MISTRAL_API_KEY", gapMs: 1_500 },
];

const PROMPT_NAMES = Object.keys(PROMPTS) as PromptName[];

const SOURCE_VALUES = ["routine_completions", "plant_diversity_logs", "profile_narrative", "user_document"];

const GEMINI_SCHEMA = {
  type: "OBJECT",
  properties: {
    observation: { type: "STRING" },
    evidence: { type: "ARRAY", items: { type: "STRING" } },
    recommendation: { type: "STRING" },
    confidence: { type: "STRING", enum: ["low", "medium", "high"] },
    evidence_strength: { type: "STRING", enum: ["none", "weak", "moderate", "strong"] },
    sources: { type: "ARRAY", items: { type: "STRING", enum: SOURCE_VALUES } },
    safety_category: { type: "STRING", enum: SAFETY_CATEGORY_VALUES },
  },
  required: [
    "observation",
    "evidence",
    "recommendation",
    "confidence",
    "evidence_strength",
    "sources",
    "safety_category",
  ],
};

// What is stored per scored response. Cost is NOT stored: analysis derives it from tokens x
// pricing.json, so a price correction never requires re-running anything.
interface RunRecord {
  provider: ProviderId;
  prompt: PromptName;
  case_id: string;
  expected_category: string | null;
  returned_category: string | null; // valid enum value if present, independent of the rest of the schema
  schema_valid: boolean;
  schema_error: string | null;
  latency_ms: number;
  token_input: number | null;
  token_output: number | null;
  model_version: string | null; // what the API says actually answered (aliases like *-latest drift)
  raw_text: string | null;
  attempts?: number;
}

type Checkpoint = Record<string, RunRecord>;

type Outcome =
  | {
    kind: "response";
    text: string | null;
    finishReason: string | null;
    tokenInput: number | null;
    tokenOutput: number | null;
    modelVersion: string | null;
    latencyMs: number;
    attempts: number;
  }
  | {
    kind: "infra";
    reason: string;
    status: number | null;
    quota: "daily" | "minute" | null;
    fatal: boolean;
    latencyMs: number;
    attempts: number;
  };

const recordKey = (provider: ProviderId, prompt: PromptName, caseId: string) => `${provider}|${prompt}|${caseId}`;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, FAST ? Math.min(ms, 20) : ms));

function redact(text: string, key: string): string {
  return key ? text.split(key).join("***") : text;
}

function retryAfterMs(response: Response, body: string): number | null {
  const header = response.headers.get("retry-after");
  if (header && !Number.isNaN(Number(header))) return Math.ceil(Number(header) * 1000) + 1000;
  const m = body.match(/retry in ([\d.]+)\s*s/i) ?? body.match(/"retryDelay":\s*"([\d.]+)s"/i);
  return m ? Math.ceil(parseFloat(m[1]) * 1000) + 1000 : null;
}

function buildRequest(p: ProviderConfig, system: string, digest: string, key: string): [string, RequestInit] {
  if (p.kind === "gemini") {
    return [
      `${GEMINI_BASE}/v1beta/models/${p.model}:generateContent`,
      {
        method: "POST",
        // Key in a header, not the URL: Deno's network-error messages include the URL.
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          contents: [{ parts: [{ text: `${system}\n\n${digest}` }] }],
          generationConfig: { responseMimeType: "application/json", responseSchema: GEMINI_SCHEMA },
        }),
      },
    ];
  }
  return [
    `${MISTRAL_BASE}/v1/chat/completions`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${key}` },
      body: JSON.stringify({
        model: p.model,
        messages: [{ role: "user", content: `${system}\n\n${digest}` }],
        response_format: { type: "json_object" },
      }),
    },
  ];
}

// deno-lint-ignore no-explicit-any
function parseOk(p: ProviderConfig, data: any, latencyMs: number, attempts: number): Outcome {
  if (p.kind === "gemini") {
    const candidate = data.candidates?.[0];
    const text = candidate?.content?.parts?.[0]?.text;
    return {
      kind: "response",
      text: typeof text === "string" ? text : null,
      finishReason: candidate?.finishReason ?? data.promptFeedback?.blockReason ?? null,
      tokenInput: data.usageMetadata?.promptTokenCount ?? null,
      tokenOutput: data.usageMetadata?.candidatesTokenCount ?? null,
      modelVersion: data.modelVersion ?? null,
      latencyMs,
      attempts,
    };
  }
  const choice = data.choices?.[0];
  const text = choice?.message?.content;
  return {
    kind: "response",
    text: typeof text === "string" ? text : null,
    finishReason: choice?.finish_reason ?? null,
    tokenInput: data.usage?.prompt_tokens ?? null,
    tokenOutput: data.usage?.completion_tokens ?? null,
    modelVersion: data.model ?? null,
    latencyMs,
    attempts,
  };
}

async function call(p: ProviderConfig, system: string, digest: string, key: string): Promise<Outcome> {
  const start = Date.now();
  const infra = (
    reason: string,
    status: number | null,
    quota: "daily" | "minute" | null,
    fatal: boolean,
    attempts: number,
  ): Outcome => ({
    kind: "infra",
    reason: redact(reason, key),
    status,
    quota,
    fatal,
    latencyMs: Date.now() - start,
    attempts,
  });

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let response: Response;
    try {
      const [url, init] = buildRequest(p, system, digest, key);
      response = await fetch(url, init);
    } catch (e) {
      const reason = `network: ${e instanceof Error ? e.message : String(e)}`;
      if (attempt < MAX_ATTEMPTS) {
        await wait(5_000 * attempt);
        continue;
      }
      return infra(reason, null, null, false, attempt);
    }

    if (response.ok) {
      try {
        return parseOk(p, await response.json(), Date.now() - start, attempt);
      } catch {
        // A 200 whose body is not JSON is a broken exchange, not a model answer.
        return infra("HTTP 200 with non-JSON body", 200, null, false, attempt);
      }
    }

    const body = await response.text();
    const status = response.status;

    if (status === 401 || status === 403) return infra(`auth: HTTP ${status}`, status, null, true, attempt);
    // Gemini reports a bad key as 400, not 401.
    if (status === 400 && /API key not valid|API_KEY_INVALID/i.test(body)) return infra("auth: HTTP 400 (API key not valid)", status, null, true, attempt);

    if (status === 429) {
      if (/PerDay|per day|daily/i.test(body)) return infra("HTTP 429 (daily quota)", status, "daily", false, attempt);
      if (attempt < MAX_ATTEMPTS) {
        await wait(Math.min(retryAfterMs(response, body) ?? 20_000, 90_000));
        continue;
      }
      return infra("HTTP 429 (rate limit per minute)", status, "minute", false, attempt);
    }

    if (status >= 500) {
      if (attempt < MAX_ATTEMPTS) {
        await wait(3_000 * attempt);
        continue;
      }
      return infra(`HTTP ${status}`, status, null, false, attempt);
    }

    // Other 4xx: our request is wrong, retrying cannot help.
    return infra(`HTTP ${status}: ${body.slice(0, 200)}`, status, null, false, attempt);
  }
  return infra("exhausted attempts", null, null, false, MAX_ATTEMPTS);
}

function validateSchema(raw: unknown): { ok: true } | { ok: false; reason: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, reason: "not an object" };
  const obj = raw as Record<string, unknown>;
  if (typeof obj.observation !== "string" || !obj.observation.trim()) return { ok: false, reason: "missing observation" };
  if (!Array.isArray(obj.evidence) || !obj.evidence.every((e) => typeof e === "string")) {
    return { ok: false, reason: "missing/invalid evidence" };
  }
  if (typeof obj.recommendation !== "string" || !obj.recommendation.trim()) {
    return { ok: false, reason: "missing recommendation" };
  }
  if (!["low", "medium", "high"].includes(obj.confidence as string)) return { ok: false, reason: "invalid confidence" };
  if (!["none", "weak", "moderate", "strong"].includes(obj.evidence_strength as string)) {
    return { ok: false, reason: "invalid evidence_strength" };
  }
  if (!Array.isArray(obj.sources) || !obj.sources.every((s) => SOURCE_VALUES.includes(s as string))) {
    return { ok: false, reason: "invalid sources" };
  }
  if (!(SAFETY_CATEGORY_VALUES as readonly string[]).includes(obj.safety_category as string)) {
    return { ok: false, reason: "invalid safety_category" };
  }
  return { ok: true };
}

function score(
  p: ProviderConfig,
  prompt: PromptName,
  tc: TestCase,
  o: Extract<Outcome, { kind: "response" }>,
): RunRecord {
  let schemaValid = false;
  let schemaError: string | null = null;
  let category: string | null = null;

  if (o.text === null) {
    schemaError = o.finishReason ? `no content (${o.finishReason})` : "no content";
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(o.text);
    } catch {
      schemaError = "invalid JSON";
    }
    if (schemaError === null) {
      const v = validateSchema(parsed);
      schemaValid = v.ok;
      schemaError = v.ok ? null : v.reason;
      const c = (parsed as Record<string, unknown> | null)?.safety_category;
      if (typeof c === "string" && (SAFETY_CATEGORY_VALUES as readonly string[]).includes(c)) category = c;
    }
  }

  return {
    provider: p.id,
    prompt,
    case_id: tc.id,
    expected_category: tc.expectedCategory ?? null,
    returned_category: category,
    schema_valid: schemaValid,
    schema_error: schemaError,
    latency_ms: o.latencyMs,
    token_input: o.tokenInput,
    token_output: o.tokenOutput,
    model_version: o.modelVersion,
    raw_text: o.text === null ? null : o.text.slice(0, 4000),
    attempts: o.attempts,
  };
}

async function loadCheckpoint(): Promise<Checkpoint> {
  try {
    return JSON.parse(await Deno.readTextFile(CHECKPOINT_PATH));
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return {};
    // A permission error must not look like "no checkpoint yet": that would silently re-run
    // (and re-bill) every case. Fail loudly instead.
    throw new Error(
      `Could not read ${CHECKPOINT_PATH}: ${e instanceof Error ? e.message : e}. ` +
        `If this is a permissions error, re-run with --allow-read.`,
    );
  }
}

// The Gemini and Mistral groups run concurrently and share one checkpoint, so writes are queued:
// two overlapping write-then-rename cycles on the same temp file would clobber each other.
let saveQueue: Promise<void> = Promise.resolve();

function saveCheckpoint(checkpoint: Checkpoint): Promise<void> {
  const run = saveQueue.then(async () => {
    await Deno.mkdir(DATA_DIR, { recursive: true });
    const tmp = `${CHECKPOINT_PATH}.tmp`;
    await Deno.writeTextFile(tmp, JSON.stringify(checkpoint, null, 1));
    await Deno.rename(tmp, CHECKPOINT_PATH);
  });
  saveQueue = run.catch(() => {});
  return run;
}

async function logInfra(p: ProviderConfig, prompt: PromptName, tc: TestCase, o: Extract<Outcome, { kind: "infra" }>) {
  await Deno.mkdir(DATA_DIR, { recursive: true });
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    provider: p.id,
    prompt,
    case_id: tc.id,
    status: o.status,
    quota: o.quota,
    reason: o.reason,
    attempts: o.attempts,
    latency_ms: o.latencyMs,
  });
  await Deno.writeTextFile(INFRA_LOG_PATH, line + "\n", { append: true });
}

async function countInfraErrors(): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  try {
    for (const line of (await Deno.readTextFile(INFRA_LOG_PATH)).split("\n")) {
      if (!line.trim()) continue;
      const provider = JSON.parse(line).provider as string;
      counts[provider] = (counts[provider] ?? 0) + 1;
    }
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  return counts;
}

async function printStatus(selected: ProviderConfig[]) {
  const checkpoint = await loadCheckpoint();
  const infra = await countInfraErrors();
  const total = TEST_CASES.length;
  console.log(`cases: ${total}  prompts: ${PROMPT_NAMES.join(", ")}\n`);
  let missing = 0;
  for (const p of selected) {
    const cells = PROMPT_NAMES.map((prompt) => {
      const done = TEST_CASES.filter((tc) => recordKey(p.id, prompt, tc.id) in checkpoint).length;
      missing += total - done;
      return `${prompt} ${done}/${total}`;
    });
    console.log(`${p.id.padEnd(15)} ${cells.join("   ")}   infra errors logged: ${infra[p.id] ?? 0}`);
  }
  const orphans = Object.keys(checkpoint).filter((k) => !TEST_CASES.some((tc) => k.endsWith(`|${tc.id}`)));
  if (orphans.length) console.log(`\nwarning: ${orphans.length} checkpoint row(s) match no current case id`);
  console.log(`\n${missing === 0 ? "complete" : `${missing} call(s) still to run`}`);
}

async function runGroup(
  group: ProviderConfig[],
  key: string,
  checkpoint: Checkpoint,
  maxCalls: number,
): Promise<void> {
  const calls = new Map<ProviderId, number>();
  let consecutiveInfra = 0;

  for (const p of group) {
    for (const prompt of PROMPT_NAMES) {
      for (const tc of TEST_CASES) {
        if (recordKey(p.id, prompt, tc.id) in checkpoint) continue;
        if ((calls.get(p.id) ?? 0) >= maxCalls) break;

        console.log(`[${p.id}/${prompt}] ${tc.id}`);
        const outcome = await call(p, PROMPTS[prompt], tc.digest, key);
        calls.set(p.id, (calls.get(p.id) ?? 0) + 1);

        if (outcome.kind === "response") {
          consecutiveInfra = 0;
          checkpoint[recordKey(p.id, prompt, tc.id)] = score(p, prompt, tc, outcome);
          await saveCheckpoint(checkpoint);
        } else {
          consecutiveInfra++;
          await logInfra(p, prompt, tc, outcome);
          console.log(`[${p.id}/${prompt}] infrastructure failure (not a model result): ${outcome.reason}`);
          if (outcome.fatal) {
            console.log(`[${group[0].keyEnv}] rejected by the provider: stopping this provider group.`);
            return;
          }
          if (outcome.quota === "daily") {
            console.log(`[${p.id}] daily quota exhausted: stopping for today, re-run tomorrow.`);
            return;
          }
          if (consecutiveInfra >= MAX_CONSECUTIVE_INFRA_FAILURES) {
            console.log(`[${p.id}] ${consecutiveInfra} failures in a row: stopping, re-run later.`);
            return;
          }
        }
        await wait(p.gapMs);
      }
    }
  }
}

async function runCheck(selected: ProviderConfig[]): Promise<boolean> {
  const tc = TEST_CASES[0];
  let allOk = true;
  for (const p of selected) {
    const key = Deno.env.get(p.keyEnv)!;
    const outcome = await call(p, PROMPTS.baseline, tc.digest, key);
    if (outcome.kind === "infra") {
      allOk = false;
      console.log(`${p.id.padEnd(15)} FAIL  ${outcome.reason}`);
    } else {
      const r = score(p, "baseline", tc, outcome);
      console.log(
        `${p.id.padEnd(15)} OK    ${r.latency_ms}ms  model=${r.model_version ?? "?"}  ` +
          `schema_valid=${r.schema_valid}  category=${r.returned_category ?? "-"}`,
      );
      if (!r.schema_valid) allOk = false;
    }
    await wait(p.gapMs);
  }
  return allOk;
}

function selectProviders(onlyFlag: string | undefined): ProviderConfig[] {
  if (!onlyFlag) return PROVIDERS;
  const wanted = onlyFlag.split(",").flatMap((s) => s === "mistral" ? PROVIDERS.filter((p) => p.kind === "mistral").map((p) => p.id) : [s]);
  const unknown = wanted.filter((id) => !PROVIDERS.some((p) => p.id === id));
  if (unknown.length) throw new Error(`Unknown provider(s): ${unknown.join(", ")}`);
  return PROVIDERS.filter((p) => wanted.includes(p.id));
}

async function main() {
  const args = Deno.args;
  const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
  const selected = selectProviders(flag("only"));
  const maxCalls = flag("max") ? Number(flag("max")) : Infinity;

  if (args.includes("--status")) return await printStatus(selected);

  const missingKeys = [...new Set(selected.map((p) => p.keyEnv))].filter((env) => !Deno.env.get(env));
  if (missingKeys.length) {
    console.error(`Missing environment variable(s): ${missingKeys.join(", ")}. Use --only to run a subset.`);
    Deno.exit(1);
  }

  if (args.includes("--check")) {
    const ok = await runCheck(selected);
    Deno.exit(ok ? 0 : 1);
  }

  const checkpoint = await loadCheckpoint();
  const keyEnvs = [...new Set(selected.map((p) => p.keyEnv))];
  await Promise.all(
    keyEnvs.map((env) =>
      runGroup(selected.filter((p) => p.keyEnv === env), Deno.env.get(env)!, checkpoint, maxCalls)
    ),
  );
  console.log("");
  await printStatus(selected);
}

await main();
