# Automation Hub

A company enrichment pipeline for private companies. You give it a name or a
website; it gives you a structured record where **every field carries its own
source, evidence and confidence score**, and anything it is not sure about is
routed to a human instead of silently guessed.

Built to replace the pattern where one LLM call is asked both to *find* and to
*know* facts about a company — which is where hallucinated company data comes
from.

---

## The core idea

The original approach sends a company to a model and asks it to produce
`hq_address`, `start_date`, `c_level_name`. The model is being asked to *recall*
facts about a small private company. It doesn't know them, so it produces
confident, well-formatted, wrong answers.

This pipeline splits that into four stages with four different failure modes:

| Stage | Question | Uses a model? |
|---|---|---|
| **Resolve** | Which company is this? | No |
| **Collect** | What does the open web actually say? | No |
| **Extract** | What do those documents state? | Yes, as a reader only |
| **Verify** | What do we believe, and how much? | No |

The rule that holds it together: **the LLM is a reader, never a source.** It
receives only the text we fetched, and every value it returns must be
accompanied by a verbatim quote from that text. Quotes are checked
automatically — a claim whose quote isn't in the source is discarded and
counted, never stored.

```
name / website
      │
      ▼
┌─────────────┐   refuses rather than guessing when a name
│   RESOLVE   │   has no website attached
└──────┬──────┘
       ▼  canonical domain
┌─────────────┐   website · JSON-LD · OpenGraph · DNS/MX · RDAP
│   COLLECT   │   Wayback · registries · careers · contacts
└──────┬──────┘   → raw pages cached forever
       ▼  corpus + observations
┌─────────────┐   deterministic rules first
│   EXTRACT   │   then LLM, gated on verbatim evidence
└──────┬──────┘
       ▼  more observations
┌─────────────┐   reconcile conflicts · score confidence
│   VERIFY    │   route low scores to humans
└──────┬──────┘
       ▼
  database + review queue
```

---

## Quick start

```bash
npm install
cp .env.example .env      # add OPENAI_API_KEY and a real contact in USER_AGENT
npm run migrate

# enrich one company and print the full report
node bin/hub.js enrich stripe.com

# with no model at all — deterministic collection only
node bin/hub.js enrich stripe.com --no-llm
```

For volume, run the API and one or more workers:

```bash
npm start        # API on :10000
npm run worker   # job workers
```

```bash
curl -X POST localhost:10000/api/companies/enrich \
  -H 'content-type: application/json' \
  -d '{"name":"Northwind Analytics","website":"northwind-analytics.com"}'
# → {"job_id": 42, "status": "pending"}

curl localhost:10000/api/companies/northwind-analytics.com
```

---

## Start here, before tuning anything

```bash
node bin/hub.js ceiling my-50-companies.csv
```

This measures your **collection ceiling**: for each field, is the answer
physically present in the text you can fetch? That number is the maximum any
extractor can ever reach.

It matters because a field stuck at 30% has one of two completely different
problems, and they have opposite fixes:

- **Low ceiling** → the website doesn't carry this. No prompt will fix it. Add a
  source.
- **High ceiling, low fill** → the text has it and your rules don't. Now
  extraction work pays off.

Most teams assume the second and it is almost always the first. The command
labels each field with which one it is.

---

## What you get back

```jsonc
{
  "domain": "northwind-analytics.com",
  "company_name": "Northwind Analytics",
  "start_date": "2014-03-11",
  "hq_address": { "formatted": "27 Water Lane, Leeds, LS11 5QN, GB", "locality": "Leeds" },
  "email_pattern": "{first}.{last}@northwind-analytics.com",
  "c_level_name": "Priya Raghunathan",
  "needs_secondary_check": true,

  "_provenance": {
    "start_date": {
      "confidence": 0.97,
      "source_url": "https://northwind-analytics.com",
      "source_type": "official_structured",
      "method": "deterministic:jsonld.foundingDate",
      "evidence": "\"foundingDate\": \"2014-03-11\"",
      "needs_review": false,
      "conflicts": null
    },
    "c_level_name": {
      "confidence": 0.62,
      "source_type": "llm_inference",
      "evidence": "Priya Raghunathan, Chief Executive Officer",
      "needs_review": true          // executive names always reach a human
    }
  }
}
```

Provenance is **per field, not per record**. When someone asks "where did this
address come from?" — and they will — there is an answer for that cell.

---

## Design decisions worth knowing about

**Domain is the primary key.** Names collide, get abbreviated and rebrand. A
domain is unique by construction. Merged records point at the survivor rather
than being deleted.

**Nothing is overwritten.** A changed value demotes the old row and inserts a
new one, so `GET /api/companies/:domain/history/:field` answers "when did this
change, and what was it before?"

**Raw pages are cached forever.** Your methodology *will* change. When it does,
`hub backfill --cache-only` re-extracts from cached HTML with no network access
— minutes instead of a multi-day re-crawl.

**The methodology is versioned config, not code.** `methodology/v1.json` holds
the schema, per-field rules, source tiers, and confidence weights. Every stored
field records the version that produced it, so you can tell exactly which
records are stale after a change. To change the rules, add `v2.json`; don't edit
`v1.json`.

**Human decisions are locked.** Once a person corrects a field, later machine
runs cannot overwrite it.

**Some sources are never fetched.** `linkedin.com`, Crunchbase, ZoomInfo and
similar are on a never-fetch list in `src/net/policy.js`: crawling them breaks
their terms, gets IPs banned, and has been litigated. LinkedIn profile URLs
still reach the database — but only when the company publishes the link on its
own site.

---

## Quality control

The pipeline is only worth having if you can tell whether it's right.

```bash
node bin/hub.js eval                  # run the golden set
node bin/hub.js metrics --overrides   # which fields humans keep correcting
node bin/hub.js metrics --calibration # is the confidence score honest?
node bin/hub.js review                # the human queue
```

**Build the golden set first.** 100–200 companies verified by hand, including
the awkward ones — rebrands, name collisions, dead domains, JavaScript-only
sites, and rows where the correct answer is *nothing*. Start from
`eval/golden-set.example.json`. Without it, every change to a prompt is a blind
swap of one unknown error rate for another.

The eval reports **precision** separately from fill rate, because they trade
off: 60% fill at 98% precision is a useful database; 95% fill at 70% precision
is worse than useless, because everything has to be re-checked by hand anyway.

**Track the override rate.** `metrics --overrides` ranks fields by how often a
human corrected the machine. That is your bug list for the next methodology
revision, written by the people actually using the data.

**Don't aim for 100% automation.** Automate the easy tier completely, score the
medium tier, and send the hard tier to a review queue *with the evidence already
gathered*. A researcher handed a pre-filled value and three source links is
5–10× faster than one starting from a blank cell. That is where the return
actually comes from.

---

## Commands

```
hub migrate                           create or update the database
hub serve [--port N]                  start the API
hub worker [--concurrency N] [--once]  run jobs from the queue

hub enrich <domain> [--name "X"]      enrich one company now, print the report
    --no-llm                          deterministic collection only
    --cache-only                      re-extract from cache, no network

hub import <file.csv> [--limit N]     queue a CSV of companies
hub backfill [--cache-only]           re-run records behind the current methodology
hub ceiling <domains.csv>             measure the collection ceiling (run this first)
hub eval [--no-llm] [--out f.json]    golden-set regression, precision/recall
hub metrics [--fill|--collectors|--overrides|--cost|--calibration]
hub review [--field X]                the human review queue
hub show <domain>                     print one stored record
hub jobs [--requeue-dead]             queue stats and dead letters
```

## API

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/companies/enrich` | queue one company → `202` + job id |
| `POST` | `/api/companies/enrich/batch` | queue up to 5000 |
| `GET` | `/api/jobs/:id` | job status and result |
| `GET` | `/api/companies/:domain` | the record, with provenance |
| `GET` | `/api/companies/:domain/history/:field` | how one cell changed over time |
| `GET` | `/api/review/queue` | fields needing a human |
| `POST` | `/api/review/:domain/:field` | `accepted` / `corrected` / `rejected` |
| `GET` | `/api/metrics` | fill rates, cost, overrides, calibration |
| `POST` | `/enrich` | legacy ScraperX endpoint, kept for compatibility |

Set `API_TOKEN` to require `Authorization: Bearer <token>` on `/api` routes.

---

## Before you scale up

- **Put a real contact address in `USER_AGENT`.** Anonymous crawlers get blocked.
- **`robots.txt` is respected by default.** Leave `RESPECT_ROBOTS=1` on.
- **GDPR applies to the people fields** (`c_level_name`, emails, profile URLs) if
  you touch EU data. Worth a conversation with whoever handles compliance before
  you scale personal-data collection.
- **Render's free tier will not carry this** — instances sleep and workers get
  killed. `render.yaml` provisions a paid instance with a persistent disk.

## Testing

```bash
npm test    # 86 tests, no network required
```

The suite runs the full pipeline against a fixture site in `test/fixtures/`,
including the cases that matter most: a fabricated quote being rejected, a
registry outranking a website on a conflicting name, and a human correction
surviving a later machine run.

## Layout

```
bin/hub.js            CLI
methodology/v1.json   versioned schema, rules, source tiers, thresholds
src/
  resolve/            name/website → canonical domain
  collect/            deterministic collectors (no model)
  extract/            LLM reader + evidence gate + derived rules
  verify/             reconciliation and confidence scoring
  store/              companies, per-field provenance, page cache
  queue/              SQLite job queue and worker pool
  api/                Express server
  eval/               golden set + collection ceiling
  metrics/            fill rate, cost, overrides, calibration
```
