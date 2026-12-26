# Learn what drives ATP adoption

## Reproduce the measurement

From the repository root:

```sh
python3 -m unittest discover -s tools/adoption -p 'test_*.py'
python3 tools/adoption/snapshot.py --end 2026-11-01 --output /tmp/atp-adoption-2026-11-01.json
```

To also write the weekly report, update the saved history and check for alerts:

```sh
python3 tools/adoption/snapshot.py --output /tmp/atp-adoption.json --report /tmp/atp-adoption.md \
  --history docs/adoption/npm-history.csv --repo . --github agent-trust-protocol/atp-core
```

- `--history` keeps one row per day and package in `npm-history.csv` and reports days that npm changed later. Where npm's downloads host can't be reached, `--from-history` builds the same report from that file.
- `--repo` flags a version that is in this repository but was never published.
- `--github` counts issues and pull requests from people outside the project. Set `GITHUB_TOKEN` to a token with push access to include visitor counts; without it they read as unavailable, never as zero.

Alerts compare weekly totals, so one very busy day can raise one. Check how much of the week fell on release dates before calling it growth. Alerts cover crossing 1,000, 2,500, 5,000 or 10,000 requests, four weeks in a row above a level, a change of more than 25% and at least 200 requests, a package that doubled to 300 or more, a halved quiet-day median for the SDK, an unpublished version, and an ATP dependency npm can't supply. Each weekly alert says how much of the week fell on release dates.

Omit --end to use yesterday UTC. Archive each JSON snapshot with its retrieval timestamp in the existing reporting process; do not create a second scheduled reporting job. It contains original daily observations and source URLs, published release dates, and current/prior 7/30-day summaries for each package. Failed sources or missing dates fail the run; they never become zero downloads.

Compare the non-release daily mean AND median between equal windows. The exclusion covers each package's publication dates, not all release-related activity. Quiet dates still contain CI, bots, dependencies and repeated installs. Compare old and new snapshots for identical dates to identify backfill. Zero observations remain visible and potentially provisional. Report SDK downloads separately from the overlapping ecosystem sum. The internal target is 5,000 requests in a rolling 30 days; it is not verified OpenAI eligibility or a unique-user count.

## Trace discovery

Use one campaign per channel, for example:

- Tutorial: https://agenttrustprotocol.com/developers?utm_source=tutorial&utm_medium=guide&utm_campaign=hermes-pilot
- Community: https://agenttrustprotocol.com/developers?utm_source=community&utm_medium=post&utm_campaign=hermes-pilot

These are naming conventions, not installed analytics. Confirm the landing page works and its existing analytics records campaign parameters before distributing. Without that verification, use participant self-report; never infer attribution from the URL alone. Do not attach tracking to npm installation or add automatic SDK telemetry.

Add these optional questions to each participant's existing feedback report:

1. Where did you first find ATP? Community, tutorial, GitHub, npm, direct invitation, other, or prefer not to say.
2. Which guide or campaign code did you use? No private links or personal information.
3. What problem brought you here, and what nearly stopped setup?

## Run the five-person pilot

Use [the existing walkthrough and issue form](../launch/developer-pilot.md). Invite independent developers through channels Larry explicitly chooses. Prepared invitations are not sent invitations. Keep participant identities private and use anonymous IDs in a private tracker.

Record source, start date, environment, setup minutes, help needed, exact stage reached, own-profile read execution, terminal hook refusal, independent output-file absence, first friction, and next requested tool. An absent file alone is inconclusive. Retain failed starts in the denominator. Count each developer once; maintainer and automated results remain separate.

At least seven days after each activation, record whether another protected action was completed. An immature follow-up is pending, not failure. Report raw starts, activations and eligible returns. Fix the first repeated setup blocker before broadening the integration. Signed-mandate revocation remains a separate unproven runtime milestone.

## Update the existing OpenAI application evidence

Larry has tried three times. Establish the prior response or submission error before selecting a follow-up channel; do not submit duplicates automatically.

The current application asks for 500-character explanations. Draft factual text only after attaching dated evidence:

- Project: ATP Core, the public open-source foundation; distinguish commercial ATP Studio.
- Usage: dated per-package npm windows; overlapping combined requests disclosed; no unique-user claim.
- Maintenance: release history, reviewed fixes, tests and actual primary-maintainer responsibilities.
- Ecosystem contribution: public protocol work and reproducible integration evidence; no W3C endorsement or standardization claim.
- Credits: concrete use for PR review, regression reproduction, test maintenance and release validation for ATP Core.
- Participant evidence: actual completed independent integrations and seven-day returns, once available.

Official references checked in the parent analysis: https://openai.com/form/codex-for-oss/ and https://developers.openai.com/community/codex-for-oss . They describe discretionary selection; this plan does not treat 5,000 downloads as guaranteed qualification.

## Low-friction Hermes feedback experiment

The package README and hook walkthrough offer Worked / Got stuck / Just exploring
links to `.github/ISSUE_TEMPLATE/hermes-quick-feedback.yml`. Each link prefills the
outcome text and title; the developer must sign in, review and explicitly submit.
The only required form field is the outcome. The optional sentence and existing
pilot link let developers provide more evidence without making it a prerequisite.
No install-time request, automatic telemetry or download gate is added.

Record the merge/deployment date before comparing results. GitHub README links
become active on main after merge; the npm README needs the normal next package
publication. Record those exposure dates separately. No package is republished
solely by editing these docs.

Review submitted quick-feedback issues weekly using title prefix `[Feedback] Hermes hook`.
Normalize outcome text to the three choices; classify other/blank answers as
unclassified, never as success. Count distinct non-bot GitHub author IDs as
**responding accounts**, deduplicating repeat submissions. Keep maintainer
responses separate. Accounts are a participation proxy, not verified people or
all unique ATP developers. Link repeat feedback and detailed pilot reports rather
than adding the same respondent twice. Do not infer independent activation from
Worked, and do not treat Just exploring as a failed setup.

Compare absolute submissions, responding accounts and reported blockers with
the preceding equal seven-day period after each surface is exposed. Missing
history is unavailable, not zero. There is no impression counter, so do not report
a response/conversion percentage using npm requests as the denominator. Link
reproducible blockers to existing bug reports, and invite willing respondents to
the detailed pilot within their thread. Do not scrape contact details or send
unsolicited messages. Keep the original activation and seven-day-return criteria.
