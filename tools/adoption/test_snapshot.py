import csv
import datetime as dt
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest import mock

from snapshot import alerts_for, combine, dependency_problems, fetch, main, merge_history, summarize, version_key, windows_for

HERE = os.path.dirname(os.path.abspath(__file__))
HISTORY = os.path.join(HERE, '..', '..', 'docs', 'adoption', 'npm-history.csv')
END = dt.date(2026, 12, 24)


def package(counts, releases=(), latest='1.0.0', **extra):
    rows = [dict(day=(END-dt.timedelta(days=59-i)).isoformat(), downloads=count) for i, count in enumerate(counts)]
    return dict(raw=dict(downloads=rows), release_dates=list(releases), latest=latest, windows=windows_for(rows, set(releases), END), sources=[], **extra)


def kinds(packages):
    return [alert['kind'] for alert in alerts_for(packages, combine(packages, END))]

class SnapshotTests(unittest.TestCase):
    def test_release_exclusion_and_zero_preserved(self):
        rows=[{'day':'2026-10-01','downloads':100},{'day':'2026-10-02','downloads':0},{'day':'2026-10-03','downloads':10}]
        r=summarize(rows,{'2026-10-01'},dt.date(2026,10,1),dt.date(2026,10,3))
        self.assertEqual((r['total'],r['release_date_total'],r['non_release_daily_mean']),(110,100,5))
        self.assertEqual(r['zero_dates'],['2026-10-02'])
    def test_missing_day_refused(self):
        with self.assertRaises(ValueError):
            summarize([],set(),dt.date(2026,10,1),dt.date(2026,10,1))
    def test_duplicate_refused(self):
        with self.assertRaises(ValueError):
            summarize([{'day':'2026-10-01','downloads':1}]*2,set(),dt.date(2026,10,1),dt.date(2026,10,1))

class AlertTests(unittest.TestCase):
    def test_flat_traffic_raises_nothing(self):
        self.assertEqual(kinds({'atp-sdk': package([20]*60)}), [])

    def test_one_noisy_day_raises_nothing(self):
        self.assertEqual(kinds({'atp-sdk': package([20]*57+[120, 20, 20])}), [])

    def test_crossing_a_milestone_is_reported_once_and_blames_the_release(self):
        packages = {'atp-sdk': package([50]*57+[1500, 50, 50], ['2026-12-22'])}
        found = alerts_for(packages, combine(packages, END))
        self.assertEqual([a['kind'] for a in found], ['weekly_milestone', 'weekly_change', 'package_spike'])
        self.assertIn('first time in the 60 days', found[0]['text'])
        self.assertIn('release traffic first', found[0]['text'])
        steady = {'atp-sdk': package([200]*60)}
        self.assertNotIn('weekly_milestone', kinds(steady))

    def test_a_repeat_crossing_is_not_called_the_first(self):
        packages = {'atp-sdk': package([200]*30+[50]*23+[200]*7)}
        self.assertIn('not the first time', alerts_for(packages, combine(packages, END))[0]['text'])

    def test_sustained_milestone_fires_once_after_four_weeks(self):
        self.assertIn('sustained_milestone', kinds({'atp-sdk': package([50]*32+[200]*28)}))
        self.assertNotIn('sustained_milestone', kinds({'atp-sdk': package([200]*60)}))

    def test_quiet_sdk_is_reported(self):
        self.assertIn('sdk_drop', kinds({'atp-sdk': package([20]*53+[4]*7)}))

    def test_unpublished_version_and_unresolvable_dependency(self):
        found = kinds({'create-atp-agent': package([5]*60, latest='1.7.0', repository_version='1.8.0', dependency_problems=['x needs y'])})
        self.assertEqual(found, ['unpublished_version', 'install_failure'])

    def test_deprecated_package_never_spikes(self):
        self.assertNotIn('package_spike', kinds({'@atpdevelopment/openclaw-atp': package([1]*53+[100]*7)}))

class RegistryTests(unittest.TestCase):
    def test_versions_order_as_numbers(self):
        self.assertGreater(version_key('1.10.0'), version_key('1.9.0'))
        self.assertGreater(version_key('1.0.0'), version_key('1.0.0-stage'))
    def test_dependency_ranges(self):
        known = {'atp-sdk': ['6.1.0', '6.2.0'], 'atp-hermes-hook': ['0.2.2']}
        need = lambda **deps: dependency_problems('cli', dict(dependencies=deps), known)
        self.assertEqual(need(**{'atp-sdk': '^6.1.0'}), [])
        self.assertEqual(need(**{'atp-sdk': '6.2.0'}), [])
        self.assertEqual(len(need(**{'atp-sdk': '^6.3.0'})), 1)
        self.assertEqual(len(need(**{'atp-hermes-hook': '^0.3.0'})), 1)
        self.assertEqual(need(chalk='^5.0.0'), [])

class HistoryTests(unittest.TestCase):
    def test_backfill_is_reported_and_older_days_are_kept(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, 'h.csv')
            with open(path, 'w') as target:
                target.write('day,package,downloads\n2026-01-01,atp-sdk,7\n2026-12-24,atp-sdk,1\n')
            changed = merge_history(path, {'atp-sdk': package([5]*60)})
            self.assertEqual(changed, [dict(day='2026-12-24', package='atp-sdk', was=1, now=5)])
            with open(path) as source:
                rows = {(r['day'], r['package']): r['downloads'] for r in csv.DictReader(source)}
            self.assertEqual((rows[('2026-01-01', 'atp-sdk')], len(rows)), ('7', 61))

class EndToEndTests(unittest.TestCase):
    """Runs the real program against local stand-ins for npm, loaded with the saved official counts."""
    def serve(self, broken=None):
        with open(HISTORY, newline='') as source:
            history = list(csv.DictReader(source))
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                from urllib.parse import unquote
                path = unquote(self.path)
                name = path.split('/', 4)[4] if path.startswith('/downloads/') else path[1:]
                if name == broken:
                    self.send_error(500)
                    return
                if path.startswith('/downloads/range/'):
                    start, last = path.split('/')[3].split(':')
                    body = dict(package=name, downloads=[dict(day=r['day'], downloads=int(r['downloads'])) for r in history if r['package'] == name and start <= r['day'] <= last])
                else:
                    body = {'time': {'1.0.0': '2026-12-24T00:00:00Z'}, 'dist-tags': {'latest': '1.0.0'}, 'versions': {'1.0.0': {}}}
                data = json.dumps(body).encode()
                self.send_response(200); self.end_headers(); self.wfile.write(data)
            def log_message(self, *args): pass
        server = HTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close); self.addCleanup(server.shutdown)
        return f'http://127.0.0.1:{server.server_port}'

    def run_main(self, base, *extra):
        with mock.patch('snapshot.API', base), mock.patch('snapshot.REGISTRY', base), \
             mock.patch.object(sys, 'argv', ['snapshot.py', '--end', '2026-12-24', *extra]), mock.patch('builtins.print'):
            main()

    def test_live_path_matches_the_official_weekly_totals(self):
        with tempfile.TemporaryDirectory() as folder:
            out, md, hist = (os.path.join(folder, n) for n in ('o.json', 'o.md', 'h.csv'))
            self.run_main(self.serve(), '--output', out, '--report', md, '--history', hist)
            with open(out) as source:
                report = json.load(source)
            week = {name: data['windows']['current_7d']['total'] for name, data in report['packages'].items()}
            # Read from https://api.npmjs.org/downloads/point/2026-12-18:2026-12-24/<package> on 2026-12-25.
            self.assertEqual(week, {'atp-sdk': 581, 'create-atp-agent': 83, '@atpdeveloper/did-atp': 264, 'atp-profiles': 478,
                                    '@atpdeveloper/atp-cli': 1174, 'atp-hermes-hook': 416, '@atpdevelopment/openclaw-atp': 12})
            self.assertEqual(report['combined']['windows']['current_7d']['total'], 3008)
            with open(hist) as source, open(HISTORY) as saved:
                # The saved history grows every day, so compare only the 60 days this run asked for.
                requested = [row for row in csv.DictReader(saved) if '2026-10-26' <= row['day'] <= '2026-12-24']
                self.assertEqual(list(csv.DictReader(source)), requested)
            with open(md) as source:
                text = source.read()
            for needed in ('3,008 package requests', 'not people, installs or projects', 'Collected ', 'Sources:', '## Alerts'):
                self.assertIn(needed, text)

    def test_only_web_addresses_are_read(self):
        for url in ('file:///etc/hostname', 'http://example.com/', 'http://127.0.0.1.example.com/'):
            with self.assertRaises(ValueError):
                fetch(url)

    def test_a_failed_source_writes_nothing(self):
        with tempfile.TemporaryDirectory() as folder:
            out, hist = os.path.join(folder, 'o.json'), os.path.join(folder, 'h.csv')
            with self.assertRaises(Exception):
                self.run_main(self.serve(broken='atp-hermes-hook'), '--output', out, '--history', hist)
            self.assertEqual(os.listdir(folder), [])

if __name__ == '__main__': unittest.main()
