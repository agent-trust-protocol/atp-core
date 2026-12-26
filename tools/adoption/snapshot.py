"""Read-only npm measurement; never installs packages or counts distinct users."""
import argparse
import csv
import datetime as dt
import json
import os
import statistics
import urllib.parse
import urllib.request

# Everything ATP publishes to npm. Private @atp/* workspace packages are not here because they are not on npm.
PACKAGES = ('atp-sdk', 'create-atp-agent', '@atpdeveloper/did-atp', 'atp-profiles',
            '@atpdeveloper/atp-cli', 'atp-hermes-hook', '@atpdevelopment/openclaw-atp')
DEPRECATED = ('@atpdevelopment/openclaw-atp',)
MILESTONES = (1000, 2500, 5000, 10000)
SUSTAINED_WEEKS = 4
DAYS = 60
API = 'https://api.npmjs.org'
REGISTRY = 'https://registry.npmjs.org'

LIMITATIONS = [
    'Package requests are not unique users, installations or projects.',
    'Non-release dates still include CI and dependency installs; this is not an organic-user estimate.',
    'Zeros can reflect reporting lag. Compare archived snapshots for backfills.',
    'Combined packages overlap: one CLI install also requests the SDK, profiles, DID and Hermes packages.',
    'Eligibility aggregation is not established.',
]


def summarize(rows, release_days, start, end):
    expected = [(start + dt.timedelta(days=i)).isoformat() for i in range((end-start).days+1)]
    by_day = {}
    for row in rows:
        day, count = row['day'], row['downloads']
        if day in by_day or not isinstance(count, int) or isinstance(count, bool) or count < 0:
            raise ValueError('Duplicate date or invalid download count')
        by_day[day] = count
    missing = sorted(set(expected)-by_day.keys())
    if missing:
        raise ValueError('Missing daily observations: ' + ', '.join(missing))
    quiet = [by_day[d] for d in expected if d not in release_days]
    return dict(total=sum(by_day[d] for d in expected), release_date_total=sum(by_day[d] for d in expected if d in release_days), non_release_days=len(quiet), non_release_daily_mean=statistics.mean(quiet) if quiet else None, non_release_daily_median=statistics.median(quiet) if quiet else None, zero_dates=[d for d in expected if by_day[d]==0])


def windows_for(rows, release_days, end):
    windows = {}
    for days in (7, 30):
        for label, offset in (('current', 0), ('previous', days)):
            last = end-dt.timedelta(days=offset)
            windows[f'{label}_{days}d'] = summarize(rows, release_days, last-dt.timedelta(days=days-1), last)
    return windows


def percent(current, previous):
    return None if not previous else round((current-previous)*100/previous, 1)


def combine(packages, end):
    """Add the packages day by day. A day counts as a release day when any ATP package was published on it."""
    totals = {}
    for data in packages.values():
        for row in data['raw']['downloads']:
            totals[row['day']] = totals.get(row['day'], 0) + row['downloads']
    releases = {day for data in packages.values() for day in data['release_dates']}
    rows = [dict(day=day, downloads=count) for day, count in sorted(totals.items())]
    weeks = []
    for back in range(DAYS // 7):
        last = end-dt.timedelta(days=7*back)
        weeks.append(dict(end=last.isoformat(), total=summarize(rows, releases, last-dt.timedelta(days=6), last)['total']))
    windows = windows_for(rows, releases, end)
    return dict(daily=rows, windows=windows, weeks=weeks,
                change_7d=percent(windows['current_7d']['total'], windows['previous_7d']['total']),
                change_30d=percent(windows['current_30d']['total'], windows['previous_30d']['total']),
                releases_7d=sorted(f"{day} {name}" for name, data in packages.items() for day in data['release_dates']
                                   if (end-dt.timedelta(days=6)).isoformat() <= day <= end.isoformat()))


def alerts_for(packages, combined):
    """Weekly comparisons only, so a single noisy day cannot raise an alert by itself."""
    found = []
    now, before = combined['windows']['current_7d'], combined['windows']['previous_7d']
    share = round(now['release_date_total']*100/now['total']) if now['total'] else 0
    cause = f'{share}% fell on release dates' + (', so treat it as release traffic first' if share >= 50 else '')
    crossed = [m for m in MILESTONES if before['total'] <= m < now['total']]
    if crossed:
        earlier = any(week['total'] > crossed[-1] for week in combined['weeks'][2:])
        found.append(dict(kind='weekly_milestone', text=f"Combined week passed {crossed[-1]:,} with {now['total']:,} requests ({'not the first time in this window' if earlier else f'first time in the {DAYS} days checked'}); {cause}."))
    change = combined['change_7d']
    if change is not None and abs(change) > 25 and abs(now['total']-before['total']) >= 200:
        found.append(dict(kind='weekly_change', text=f"Combined requests {'rose' if change > 0 else 'fell'} {abs(change)}% week over week ({before['total']:,} to {now['total']:,}); {cause}."))
    recent = [week['total'] for week in combined['weeks'][:SUSTAINED_WEEKS+1]]
    held = [m for m in MILESTONES if len(recent) == SUSTAINED_WEEKS+1 and min(recent[:-1]) > m >= recent[-1]]
    if held:
        found.append(dict(kind='sustained_milestone', text=f'{SUSTAINED_WEEKS} weeks in a row above {held[-1]:,} combined requests.'))
    for name, data in packages.items():
        if name in DEPRECATED:
            continue
        this, last = data['windows']['current_7d'], data['windows']['previous_7d']
        if this['total'] >= 300 and this['total'] >= 2*max(last['total'], 1):
            found.append(dict(kind='package_spike', package=name, text=f"{name} went from {last['total']:,} to {this['total']:,} requests in a week; {this['release_date_total']:,} of them on its own release dates."))
        if name == 'atp-sdk':
            quiet, normal = this['non_release_daily_median'], data['windows']['previous_30d']['non_release_daily_median']
            if quiet is not None and normal and normal >= 10 and quiet <= normal/2:
                found.append(dict(kind='sdk_drop', package=name, text=f'atp-sdk quiet-day median fell to {quiet:g} from {normal:g} a day.'))
        repo, published = data.get('repository_version'), data['latest']
        if repo and version_key(repo) > version_key(published):
            found.append(dict(kind='unpublished_version', package=name, text=f'{name} {repo} is in the repository but npm still serves {published}.'))
        for problem in data.get('dependency_problems', []):
            found.append(dict(kind='install_failure', package=name, text=problem))
    return found


def version_key(version):
    core, _, pre = version.partition('-')
    return tuple(int(part) for part in core.split('.')), pre == '', pre


def dependency_problems(name, manifest, known):
    """Exact and caret ranges on other ATP packages must have a published version, or a fresh install fails."""
    problems = []
    for dep, wanted in (manifest.get('dependencies') or {}).items():
        if dep not in known:
            continue
        minimum = wanted.lstrip('^')
        if not minimum[:1].isdigit():
            continue
        floor = version_key(minimum)
        ok = any(v == minimum if wanted == minimum else version_key(v) >= floor and caret(v, minimum) and '-' not in v for v in known[dep])
        if not ok:
            problems.append(f'{name} needs {dep}@{wanted}, and npm has no such version.')
    return problems


def caret(version, minimum):
    a, b = version_key(version)[0], version_key(minimum)[0]
    fixed = next((i for i, part in enumerate(b) if part), len(b)-1)
    return a[:fixed+1] == b[:fixed+1]


def fetch(url, headers=None):
    if not url.startswith(('https://', 'http://127.0.0.1:')):  # The local address is the test stand-in.
        raise ValueError(f'Refusing to read {url}: only https addresses are allowed.')
    request = urllib.request.Request(url, headers={'User-Agent': 'atp-adoption-snapshot', **(headers or {})})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def github_signals(repo, end, token=None):
    """Counts people outside the project, using GitHub's own author_association. Traffic needs a push-level token."""
    base = f'https://api.github.com/repos/{repo}'
    headers = {'Accept': 'application/vnd.github+json', **({'Authorization': f'Bearer {token}'} if token else {})}
    start = end-dt.timedelta(days=6)
    info = fetch(base, headers)
    signals = dict(source=base, stars=info['stargazers_count'], forks=info['forks_count'], watchers=info['subscribers_count'])
    counts = dict(outside_issues=0, outside_pull_requests=0, outside_authors=set())
    for page in range(1, 11):
        items = fetch(f'{base}/issues?state=all&per_page=100&page={page}&since={start}T00:00:00Z', headers)
        for item in items:
            if not start.isoformat() <= item['created_at'][:10] <= end.isoformat():
                continue
            if item['user']['type'] == 'Bot' or item['author_association'] in ('OWNER', 'MEMBER', 'COLLABORATOR'):
                continue
            counts['outside_pull_requests' if 'pull_request' in item else 'outside_issues'] += 1
            counts['outside_authors'].add(item['user']['id'])
        if len(items) < 100:
            break
    signals.update(counts, outside_authors=len(counts['outside_authors']))
    try:
        views = fetch(f'{base}/traffic/views', headers)
        signals['views_14d'], signals['unique_visitors_14d'] = views['count'], views['uniques']
    except Exception:
        signals['views_14d'] = signals['unique_visitors_14d'] = None  # Needs push access; unavailable is not zero.
    return signals


def merge_history(path, packages):
    """Keep one row per day and package. A later npm backfill updates the row and is reported."""
    rows, changed = {}, []
    if os.path.exists(path):
        with open(path, newline='') as source:
            rows = {(r['day'], r['package']): int(r['downloads']) for r in csv.DictReader(source)}
    for name, data in packages.items():
        for row in data['raw']['downloads']:
            key = (row['day'], name)
            if key in rows and rows[key] != row['downloads']:
                changed.append(dict(day=row['day'], package=name, was=rows[key], now=row['downloads']))
            rows[key] = row['downloads']
    temporary = f'{path}.tmp'
    with open(temporary, 'w', newline='') as target:
        writer = csv.writer(target, lineterminator='\n')
        writer.writerow(('day', 'package', 'downloads'))
        writer.writerows((day, name, count) for (day, name), count in sorted(rows.items()))
    os.replace(temporary, path)
    return changed


def rows_from_history(path, package, start, end):
    with open(path, newline='') as source:
        return [dict(day=r['day'], downloads=int(r['downloads'])) for r in csv.DictReader(source)
                if r['package'] == package and start.isoformat() <= r['day'] <= end.isoformat()]


def repository_versions(root):
    """Maps package name to the version in this checkout, so an unpublished release shows up."""
    versions = {}
    base = os.path.join(root, 'packages')
    for entry in sorted(os.listdir(base)):
        manifest = os.path.join(base, entry, 'package.json')
        if os.path.exists(manifest):
            with open(manifest) as source:
                data = json.load(source)
            if not data.get('private'):
                versions[data['name']] = data['version']
    return versions


def markdown(report):
    combined, end = report['combined'], report['end']
    now, before = combined['windows']['current_7d'], combined['windows']['previous_7d']
    month, month_before = combined['windows']['current_30d'], combined['windows']['previous_30d']
    start = (dt.date.fromisoformat(end)-dt.timedelta(days=6)).isoformat()
    share = round(now['release_date_total']*100/now['total']) if now['total'] else 0
    sign = lambda value: 'n/a' if value is None else f'{value:+g}%'
    ranked = sorted(report['packages'].items(), key=lambda item: -(item[1]['windows']['current_7d']['total']-item[1]['windows']['previous_7d']['total']))
    lines = [
        f'# ATP adoption, week of {start} to {end} (UTC)', '',
        f"Collected {report['retrieved_at']}. Data: {report['data_source']}.", '',
        f"**{now['total']:,} package requests**, {sign(combined['change_7d'])} on the week before ({before['total']:,}). 30 days: {month['total']:,}, {sign(combined['change_30d'])} ({month_before['total']:,} before).", '',
        f'{share}% of the week fell on a day when an ATP package was released. Package requests are not people, installs or projects.', '',
        '## By package', '', '| Package | Week | Week before | 30 days | Quiet-day median | npm version |', '| --- | ---: | ---: | ---: | ---: | --- |']
    for name, data in ranked:
        w = data['windows']
        median = w['current_30d']['non_release_daily_median']
        lines.append(f"| {name}{' (deprecated)' if name in DEPRECATED else ''} | {w['current_7d']['total']:,} | {w['previous_7d']['total']:,} | {w['current_30d']['total']:,} | {'n/a' if median is None else f'{median:g}'} | {data['latest']} |")
    top = [f"{name} ({data['windows']['current_7d']['total']-data['windows']['previous_7d']['total']:+,})" for name, data in ranked[:3]]
    lines += ['', f"Largest movers: {', '.join(top)}. Releases this week: {'; '.join(combined['releases_7d']) or 'none'}.", '', '## People outside the project', '']
    github = report.get('github')
    if github:
        visitors = 'unavailable (needs a token with push access)' if github['unique_visitors_14d'] is None else f"{github['unique_visitors_14d']:,} unique visitors, {github['views_14d']:,} views"
        lines += [f"- Issues opened: {github['outside_issues']}. Pull requests opened: {github['outside_pull_requests']}. Distinct authors: {github['outside_authors']}.",
                  f"- Stars {github['stars']}, forks {github['forks']}, watchers {github['watchers']}. GitHub traffic over 14 days: {visitors}."]
    else:
        lines.append('- GitHub was not collected in this run. That is missing data, not zero activity.')
    lines += ['- First-run success, returning developers and production use are not measured by this tool. Take them from the pilot tracker.', '', '## Alerts', '']
    lines += [f"- {alert['text']}" for alert in report['alerts']] or ['- None.']
    if report.get('backfilled'):
        lines += ['', f"npm changed {len(report['backfilled'])} earlier daily counts since the last run."]
    lines += ['', '## Method', '', f'Complete, equal UTC windows from npm daily counts, {DAYS} days collected. A release day is any day an ATP package version was published.', '']
    lines += [f'- {item}' for item in LIMITATIONS]
    lines += ['', 'Sources:', ''] + [f'- {url}' for data in report['packages'].values() for url in data['sources']]
    if github:
        lines.append(f"- {github['source']}")
    return '\n'.join(lines) + '\n'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--end', type=dt.date.fromisoformat, default=dt.datetime.now(dt.timezone.utc).date()-dt.timedelta(days=1))
    parser.add_argument('--output', required=True)
    parser.add_argument('--report', help='also write a Markdown weekly report here')
    parser.add_argument('--history', help='CSV of day,package,downloads to update with this run')
    parser.add_argument('--from-history', action='store_true', help='read daily counts from --history instead of the npm downloads API')
    parser.add_argument('--repo', help='path of an atp-core checkout, to flag versions that were never published')
    parser.add_argument('--github', metavar='OWNER/REPO', help='also collect GitHub signals; uses GITHUB_TOKEN when set')
    args = parser.parse_args()
    if args.from_history and not args.history:
        parser.error('--from-history needs --history')
    start = args.end-dt.timedelta(days=DAYS-1)
    source = f'saved daily counts in {os.path.basename(args.history)}' if args.from_history else 'npm downloads API'
    report = dict(retrieved_at=dt.datetime.now(dt.timezone.utc).isoformat(), end=args.end.isoformat(), data_source=source, packages={}, limitations=LIMITATIONS)
    in_repo = repository_versions(args.repo) if args.repo else {}
    manifests, known = {}, {}
    for package in PACKAGES:
        encoded = urllib.parse.quote(package, safe='')
        url = f'{API}/downloads/range/{start}:{args.end}/{encoded}'
        if args.from_history:
            raw = dict(package=package, downloads=rows_from_history(args.history, package, start, args.end))
        else:
            raw = fetch(url)
        if raw.get('package') != package:
            raise ValueError('Package identity mismatch')
        registry_url = f'{REGISTRY}/{encoded}'
        registry = fetch(registry_url)
        releases = sorted({v[:10] for k,v in registry['time'].items() if k not in ('created','modified')})
        latest = registry['dist-tags']['latest']
        manifests[package], known[package] = registry['versions'][latest], list(registry['versions'])
        report['packages'][package] = dict(sources=[url,registry_url], latest=latest, release_dates=releases, windows=windows_for(raw['downloads'], releases, args.end), raw=raw)
        if package in in_repo:
            report['packages'][package]['repository_version'] = in_repo[package]
    for package, manifest in manifests.items():
        report['packages'][package]['dependency_problems'] = dependency_problems(package, manifest, known)
    report['combined'] = combine(report['packages'], args.end)
    if args.github:
        report['github'] = github_signals(args.github, args.end, os.environ.get('GITHUB_TOKEN'))
    report['alerts'] = alerts_for(report['packages'], report['combined'])
    # Write only after every source validates; a failed fetch must not become zero.
    if args.history and not args.from_history:
        report['backfilled'] = merge_history(args.history, report['packages'])
    with open(args.output, 'w') as target:
        json.dump(report,target,indent=2)
    if args.report:
        with open(args.report, 'w') as target:
            target.write(markdown(report))
    print(json.dumps(dict(end=report['end'], combined={k: v['total'] for k, v in report['combined']['windows'].items()}, change_7d=report['combined']['change_7d'], alerts=[a['text'] for a in report['alerts']]),indent=2))

if __name__ == '__main__':
    main()
