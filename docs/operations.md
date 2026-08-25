# Operations

## Week one: measure before you build

Do these in order. Skipping to prompt-tuning is the standard way to spend a
month on the wrong problem.

### 1. Time the manual baseline

Take 20 companies and have someone fill the schema by hand, timing it per field.
You need this to prove value later, and to know which fields are even worth
automating. A field that takes 5 seconds by hand is not where the return is.

### 2. Measure the collection ceiling

```bash
node bin/hub.js ceiling my-50-companies.csv --limit 50
```

For every field this reports:

- `ceiling` — the answer is present *somewhere* in fetchable text. This is the
  hard maximum for any extractor.
- `deterministic_fill` — what the rules already get, with no model.
- `remaining_for_extraction` — the gap an LLM could still close.
- `verdict` — which problem you actually have.

The verdicts:

| Verdict | Meaning | What to do |
|---|---|---|
| `collection problem` | the website doesn't carry this | add a source; no prompt will help |
| `extraction opportunity` | the text has it, rules don't | worth the model spend |
| `already handled by rules` | deterministic already gets it | do **not** send it to an LLM |

### 3. Build the golden set

Copy `eval/golden-set.example.json` to `eval/golden-set.json` and fill it with
100–200 hand-verified companies. Coverage beats volume. Include:

- a rebrand (old name should appear in `name_variations`)
- a company much older than its domain
- two real companies with the same name
- a subsidiary of a holding company
- a non-English site
- a nearly-empty single-page site
- a dead or parked domain
- a JavaScript-only site

**Set fields to `null` where the correct answer is "not stated anywhere."**
Those rows are the most valuable in the set: they are what catches a model that
has quietly started guessing again. The eval scores them as `true_negative` when
the pipeline correctly stays silent, and `false_positive` when it invents.

### 4. Get a baseline

```bash
node bin/hub.js eval --no-llm --out baseline-rules.json
node bin/hub.js eval          --out baseline-full.json
```

Now every later change has something to be compared against.

## Running it

```bash
npm start        # API
npm run worker   # workers — run several
```

```bash
node bin/hub.js import companies.csv        # queue a spreadsheet
node bin/hub.js jobs                        # queue depth, dead letters
node bin/hub.js jobs --requeue-dead         # retry dead letters after a fix
```

CSV headers can be any of `name` / `company` / `company_name` and `website` /
`url` / `domain`.

Tune throughput with `WORKER_CONCURRENCY`. Politeness is enforced per host in
the fetcher, so raising concurrency does not make you rude to any one site.

## Changing the methodology

1. `cp methodology/v1.json methodology/v2.json` and edit v2.
2. `node bin/hub.js eval --cache-only --out v2-eval.json` — compare with your
   baseline **before** deploying.
3. `METHODOLOGY_VERSION=v2` in the environment.
4. `node bin/hub.js backfill --dry-run` to see the scope.
5. `node bin/hub.js backfill --cache-only` to re-extract from cached HTML with
   no network access.

Never edit a version other people's records already reference — you lose the
ability to tell which records are stale.

## Watching quality

```bash
node bin/hub.js metrics --fill          # per-field fill rate and avg confidence
node bin/hub.js metrics --overrides     # where humans keep correcting you
node bin/hub.js metrics --collectors    # which sources earn their keep
node bin/hub.js metrics --cost          # cost per enriched company
node bin/hub.js metrics --calibration   # is the confidence score honest?
```

**Override rate** is the one to act on. It ranks fields by how often a reviewer
corrected or rejected the machine value. That is a bug list for the methodology,
written by the people using the data.

**Calibration** buckets reviewed fields by claimed confidence and compares with
how often a human accepted them. A well-calibrated 0.9 bucket is accepted about
90% of the time. If the buckets are flat, the score is decoration and the review
threshold means nothing — retune `sourceTiers` weights until they separate.

**Collector performance**: a collector with a low success rate and few
observations is costing you latency for nothing. Either fix it or drop it.

## Running the review queue

```bash
node bin/hub.js review --field c_level_name --limit 20
```

Or through the API, which is what a small internal review UI should call:

```bash
curl localhost:10000/api/review/queue?limit=50

curl -X POST localhost:10000/api/review/acme.com/c_level_name \
  -H 'content-type: application/json' \
  -d '{"decision":"corrected","value":"Priya Raghunathan","reviewer":"you@company.com"}'
```

Three decisions:

- `accepted` — the value was right; the flag clears, the value stays
- `corrected` — supply the right value; it is stored at confidence 1 and locked
  against later machine runs
- `rejected` — there is no correct value; the field is set to null and locked

Every decision is recorded, which is what makes the override and calibration
metrics work. Reviewers should never edit the database directly — you lose the
signal.

## Cost control

- Run `--no-llm` first on any new batch and see how far rules get you.
- The page cache means re-extraction is free. Never re-crawl to re-extract.
- `LLM_MAX_INPUT_CHARS` caps corpus size per call.
- `metrics --cost` gives cost per enriched company; multiply by your book size
  before scaling.
- Classification and summarisation work fine on a small model. Reserve a larger
  one for a second pass over fields that keep landing in review.

## Troubleshooting

**Everything comes back empty.** Check `site_reachable` in the enrich report.
Outbound network blocked, or the site is JavaScript-rendered — the fetcher reads
HTML, it does not run a browser.

**A field is always in review.** Check `metrics --calibration`. Either its
threshold in the methodology is too high, or the only source feeding it is a low
tier.

**The LLM rejection count is climbing.** Look at `stages.extract.llm.rejected`
in an enrich report. A rise in `rejectedUnverifiable` means the model started
inventing quotes — usually after a model or prompt change. The gate is doing its
job; fix the prompt.

**Jobs are dead-lettering.** `hub jobs` shows the errors. Permanent failures are
usually unresolvable names, which need a human to supply a website.

**A wrong company got enriched.** Check `resolution_confidence` in `_meta`.
Below about 0.7 means the name and site disagreed. Correct the input website and
re-run; use `mergeCompany` if two records turned out to be one company.
