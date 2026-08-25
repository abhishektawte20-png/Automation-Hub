# The methodology file

`methodology/v1.json` is the contract between what you want and what the
pipeline produces. It is configuration, not code, for one reason: the rules
change constantly, and every stored field records the version that produced it,
so `hub backfill` can re-run exactly the records a change affects.

**Add `v2.json`; don't edit `v1.json`.** Once records reference a version, that
version has to keep meaning what it meant.

## Field specification

```jsonc
"start_date": {
  "type": "date",                  // string | string[] | url | date | address | enum | object
  "tier": "medium",                // easy | medium | hard — your honest expectation
  "methods": ["deterministic", "llm"],
  "description": "…",              // for humans
  "prompt": "…",                   // for the model, inlined into the schema
  "reviewThreshold": 0.75,         // overrides the methodology default
  "personalData": true             // marks GDPR-relevant fields
}
```

Constraints the extractor enforces automatically, so they never depend on the
model complying:

| Key | Effect |
|---|---|
| `allowedValues` | value must be from the list, else discarded |
| `allowedValuesFrom` | reuse another field's list |
| `maxItems` | lists are truncated |
| `maxWords` | long strings are truncated, not rejected |
| `mustStartWith` | value must open with this phrase |
| `mustNotStartWithCompanyName` | rejects the classic "Acme is a company that…" |

## Automation tiers

The `tier` is your honest expectation for a private company. It is documentation
for whoever reads a fill-rate report and wonders whether 45% is good.

| Tier | Realistic | Fields |
|---|---|---|
| `easy` | ~95% | website, socials, HQ address, descriptions, keywords, industry |
| `medium` | 60–80% | email pattern, name variations, start date, locations |
| `hard` | <50% | executive names, headcount, ownership |

Chasing 100% on a `hard` field is how automation projects stall. Get the easy
tier complete, score the medium tier, and route the hard tier to humans with the
evidence pre-gathered.

## Source tiers

```jsonc
"registry":            0.95   // government / company registry
"official_structured": 0.92   // JSON-LD, OpenGraph on the company's own site
"dns":                 0.90   // DNS / RDAP records
"official_text":       0.82   // body text of the company's own site
"archive":             0.70   // web archive
"third_party":         0.55   // directories, aggregators
"inference":           0.50   // derived by rule from other fields
"llm_inference":       0.45   // model judgement over fetched text
```

These weights are the backbone of conflict resolution: when two sources
disagree, the higher tier wins and the loser is recorded as a conflict.

Note that `llm_inference` sits at the bottom **on purpose**. A model reading a
page is less reliable than the page's own structured data, and treating it that
way is what keeps a confident wrong answer from outranking a correct one.

Tune these against `hub metrics --calibration`, not by intuition.

## Confidence weights

```jsonc
"agreementBonus":            0.08,  // per additional distinct source tier
"maxAgreementBonus":         0.16,
"conflictPenalty":           0.25,  // scaled by the dissenting source's tier
"officialDomainBonus":       0.05,
"staleSourcePenaltyPerYear": 0.02,
"maxStalePenalty":           0.10
```

A conflict costs more than agreement gains. That asymmetry is deliberate:
agreement means two sources are probably right, but a conflict means at least
one source is definitely wrong and you don't know which.

## The extraction prompt

`extractionPrompt.system` is the instruction that makes the whole design
enforceable:

> You are an extraction tool… You have no knowledge of this company beyond the
> text provided. Guessing is a failure; an empty field is a correct answer when
> the text does not say.

The prompt is only half of it. `verifyClaim()` in `src/extract/llm.js` checks
every quote against the corpus afterwards, so compliance is verified rather than
trusted. Editing the system prompt changes the model's inclination; it does not
change what gets stored.

## Fields inherited from ScraperX

Every field from the original prompt is carried over, with these changes:

| Field | Change |
|---|---|
| `source_citation` | replaced by per-field provenance in `_provenance` |
| `needs_secondary_check` | now computed from per-field review flags, not asked of the model |
| `c_level_linkedin` | filled only from a link the company publishes; LinkedIn is never crawled |
| `start_date` | corroborated against domain registration and archive history |
| `email_pattern` | derived by matching real addresses against known names, not guessed |
| `short_description` | the 28-word and no-leading-name rules are enforced in code |
| `primary_industry` | constrained to an enum; off-list values are discarded |

New fields: `c_level_title`, `employee_count_hint`, `locations`, `tech_signals`.

Internal fields are prefixed with `_` (`_domain_registered`, `_first_archived`,
`_emails`, `_mail_provider`). They feed cross-field checks and never appear in
the delivered record.
