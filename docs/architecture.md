# Architecture

## Why four stages

The failure modes of company enrichment are distinct, and collapsing them into
one model call makes all of them invisible:

| Stage | Fails by | Consequence if wrong |
|---|---|---|
| Resolve | picking the wrong company | every field afterwards is confidently wrong |
| Collect | not fetching the page that has the answer | a field looks unautomatable when it isn't |
| Extract | inventing a value the text doesn't support | plausible, unverifiable data in the database |
| Verify | trusting a weak source over a strong one | conflicts resolved by accident of ordering |

Each stage has one job and its own diagnostics, so when a field is wrong you can
tell *which* of those four things went wrong.

## Resolve

`src/resolve/resolver.js`

Input can be a website, a name, or both. Output is a canonical domain plus a
confidence of its own.

- A supplied website is trusted, then verified by fetching the homepage and
  comparing the name the site claims for itself against the name supplied.
  Agreement raises confidence to 0.97; disagreement drops it to 0.62 and the
  record is flagged.
- A name with no website gets a handful of conservative domain guesses, each of
  which must pass the same name-agreement check.
- **A name that cannot be resolved is refused, not guessed.** Searching the open
  web for a company name is exactly where wrong-company errors come from. A
  human picking the right domain once is far cheaper than a wrong record
  propagating silently into the database.

Redirects across registrable domains are followed and noted — that usually means
an acquisition or rebrand, and the destination is the live entity.

## Collect

`src/collect/`

Deterministic only. No model runs here. Nine collectors, each isolated so one
dead source never fails an enrichment:

| Collector | Gives | Tier |
|---|---|---|
| `website` | 5–10 targeted pages, not a crawl | — |
| `structured` | JSON-LD `Organization`, OpenGraph, meta | `official_structured` |
| `people` | schema.org `Person` + team-card markup | `official_structured` / `official_text` |
| `contacts` | emails, phones, socials, email pattern | `official_text` |
| `careers` | stack, offices, hiring shape | `official_text` |
| `dns` | MX (mail provider), TXT (SaaS in use) | `dns` |
| `rdap` | domain registration date, registrant org | `dns` / `registry` |
| `wayback` | first archived snapshot | `archive` |
| `registry` | incorporation date, registered address, former names | `registry` |

**Targeted fetching, not crawling.** `/`, `/about`, `/contact`, `/team`,
`/careers`, `/legal` plus whatever the homepage navigation actually links to.
Eight named pages beat five hundred crawled ones: that is where companies put
the facts, and a bounded list keeps cost and politeness predictable.

**Structured data first.** JSON-LD is the company's own labelled description of
itself, written for search engines. It is exact, free, and available before any
model runs. Anything a selector or regex can do is never sent to an LLM.

Everything derivable from pages lives in `observeFromPages()`, so a cache-only
re-extraction runs the identical logic over cached HTML.

## Extract

`src/extract/`

Two paths.

**Deterministic rules** (`deterministic.js`) derive what can be derived: the
meta description becomes `short_description` (with the company name stripped
from the front, per methodology), the HQ address implies a location, named
technologies become keywords.

**The LLM** (`llm.js`) receives only the fetched corpus, with each document
given an id, and is told it has no other knowledge of this company. It must
return, for every value, a verbatim quote and the id of the document it came
from.

Then `verifyClaim()` gates every claim:

1. Is there a quote? No quote → dropped (`rejectedNoEvidence`).
2. Is the quote actually in the corpus? Comparison is whitespace- and
   punctuation-insensitive, because models re-wrap quotes. Not found → dropped
   (`rejectedUnverifiable`).
3. Does the value appear in its own quote? For short scalar fields, a quote that
   merely mentions the company is not support → dropped.
4. Does the value satisfy the field's declared shape? Enum values must be from
   the list, dates must be plausible, `full_description` must open with the
   required phrase → dropped (`rejectedInvalid`).

Rejections are counted per run and surface in the logs and metrics. A rising
rejection rate is an early warning that a prompt or model change has started
producing fiction.

## Verify

`src/verify/`

`reconcile()` turns many observations into one stored value per field.

**Scalars compete.** Candidates are bucketed by normalised value, so "Acme Ltd"
and "acme ltd." are one claim, not two. The winner is the bucket with the best
source tier, with corroboration as a tiebreak. Losing buckets are stored as
`conflicts` — unless they are near-duplicates, since "Acme Ltd" vs "Acme
Limited" is not a real disagreement and should not push a good field into review.

**Lists and maps merge.** Two collectors finding two different social handles
are both right.

**Confidence** combines four things, in order of weight:

1. Source tier (`registry` 0.95 → `llm_inference` 0.45)
2. Agreement across *distinct source tiers* — three pages of one website are one
   source, not three
3. Conflict, weighted by how credible the dissenting source is. A conflict costs
   more than agreement gains, because a conflict means someone is wrong and we
   don't know who
4. Staleness

Cross-field checks catch what per-field logic cannot:

- A founding date later than the domain's own registration is penalised. The
  reverse — an old company with a young domain — is normal and is not.
- A company name with nothing in common with its domain is flagged.
- An executive name resting on the model alone always reaches a human,
  regardless of score. It is the field that does the most damage when wrong.
- An email pattern on a domain that isn't the company's is flagged.

Anything below the field's threshold goes to the review queue instead of being
served as fact.

## Storage

`src/store/`, `src/db/schema.sql`

- `companies` — keyed on domain; merges point at the survivor
- `company_fields` — one row per value, `is_current` marks the live one; changed
  values demote rather than overwrite, so history is queryable
- `field_reviews` — every human decision, which powers the override-rate metric
- `page_cache` — raw HTML, never evicted
- `collection_runs`, `llm_calls` — per-source success and per-record cost
- `jobs` — durable queue with leases
- `host_state` — crawl politeness shared across worker processes

Human-authored values are locked: `setField` refuses to let a machine run
overwrite `method = 'human'`.

## Queue

`src/queue/`

SQLite-backed, because enrichment takes 30–90 seconds and fails for transient
reasons. Claiming uses a **lease**, not a lock, so a worker that dies mid-job
releases its work automatically instead of stranding it in `running` forever.
Retries back off exponentially with jitter; exhausted jobs become `dead` rather
than vanishing, so the dead-letter list is something a person can inspect and
requeue.

Dedupe keys stop a spreadsheet imported twice from enriching everything twice.

Concurrency is safe because the per-host rate limiter lives in the fetcher: a
pool of twenty workers still touches any single site politely.

## Extending it

**Add a field:** add it to `methodology/v1.json` with a type, tier, methods and
threshold. If it is `llm`-extractable, the prompt builds itself.

**Add a source:** write a collector returning `observation()` objects with a
`sourceType` present in `sourceTiers`, and register it in
`src/collect/index.js`. Confidence, reconciliation and metrics pick it up with
no further work.

**Change the rules:** copy `v1.json` to `v2.json`, edit, set
`METHODOLOGY_VERSION=v2`, then `hub backfill --cache-only`.
