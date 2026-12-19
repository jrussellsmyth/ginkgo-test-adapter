import * as assert from 'assert';
import {
    buildDiscoveryArgs,
    buildRunArgs,
    classifyOutcome,
    escapeRegex,
    indexReports,
    isFailureState,
    isNoSuitesOutput,
    makeLeafKey,
    resolveSuiteKey,
    specResult,
    SuiteJson,
} from '../ginkgoLogic';

suite('ginkgoLogic', () => {
    test('failure states include panics and timeouts', () => {
        for (const s of ['failed', 'panicked', 'timedout', 'interrupted', 'aborted']) {
            assert.ok(isFailureState(s), s);
            assert.strictEqual(specResult(s), 'failed');
        }
        assert.strictEqual(specResult('passed'), 'passed');
        assert.strictEqual(specResult('pending'), 'skipped');
        assert.strictEqual(specResult(undefined), 'skipped');
    });

    test('a killed, cancelled or errored run is never ok', () => {
        const base = { code: 0, signal: null, cancelled: false };
        assert.strictEqual(classifyOutcome(base, true), 'ok');
        assert.strictEqual(classifyOutcome({ ...base, code: 1 }, true), 'failed');
        assert.strictEqual(classifyOutcome({ ...base, code: null, signal: 'SIGTERM' }, true), 'error');
        assert.strictEqual(classifyOutcome({ ...base, code: null }, true), 'error');
        assert.strictEqual(classifyOutcome({ ...base, cancelled: true }, true), 'cancelled');
        assert.strictEqual(classifyOutcome({ ...base, spawnError: 'ENOENT' }, true), 'error');
        assert.strictEqual(classifyOutcome(base, false), 'error', 'exit 0 without a report is not a pass');
        assert.strictEqual(classifyOutcome({ ...base, code: 1 }, false), 'error');
    });

    test('relative suite paths resolve against the workspace, absolute ones are kept', () => {
        assert.strictEqual(resolveSuiteKey('/ws', 'pkg/a'), '/ws/pkg/a');
        assert.strictEqual(resolveSuiteKey('/ws', '/other/b'), '/other/b');
    });

    test('leaf keys distinguish same text on different lines and survive "::" in names', () => {
        const a = makeLeafKey('/s', ['x::y'], 'does it', '/s/a_test.go', 10);
        const b = makeLeafKey('/s', ['x::y'], 'does it', '/s/a_test.go', 11);
        const c = makeLeafKey('/s', ['x', 'y'], 'does it', '/s/a_test.go', 10);
        assert.notStrictEqual(a, b);
        assert.notStrictEqual(a, c);
    });

    test('indexReports keeps specs that share a key', () => {
        const loc = { FileName: '/s/a_test.go', LineNumber: 5 };
        const reports: SuiteJson[] = [{
            SuitePath: '/s', SuiteDescription: 'S',
            SpecReports: [
                { ContainerHierarchyTexts: ['c'], LeafNodeText: 'loop', LeafNodeLocation: loc, State: 'passed' },
                { ContainerHierarchyTexts: ['c'], LeafNodeText: 'loop', LeafNodeLocation: loc, State: 'failed' },
            ],
        }];
        const index = indexReports(reports, '/ws');
        const list = index.get(makeLeafKey('/s', ['c'], 'loop', loc.FileName, loc.LineNumber));
        assert.deepStrictEqual(list?.map((s) => s.State), ['passed', 'failed']);
    });

    test('run args', () => {
        const suite = buildRunArgs({ kind: 'suite', outJson: '/o.json', isDebug: false, buildTags: [] });
        assert.deepStrictEqual(suite, ['run', '--json-report=/o.json']);

        const all = buildRunArgs({ kind: 'all', outJson: '/o.json', isDebug: false, buildTags: ['a', 'b'] });
        assert.ok(all.includes('-r') && all.includes('--keep-going') && all.includes('--tags=a,b'));

        const leaf = buildRunArgs({ kind: 'leaf', outJson: '/o.json', isDebug: false, buildTags: [], file: 'C:\\x\\a.go', line: 3 });
        assert.ok(leaf.includes('--focus-file=C:\\\\x\\\\a\\.go:3'), leaf.join(' '));
    });

    test('debug args never include -r, a subcommand or tags', () => {
        const args = buildRunArgs({ kind: 'suite', outJson: '/o.json', isDebug: true, buildTags: ['t'] });
        assert.deepStrictEqual(args, ['-ginkgo.json-report=/o.json']);
        const all = buildRunArgs({ kind: 'all', outJson: '/o.json', isDebug: true, buildTags: [] });
        assert.ok(!all.includes('-r'));
    });

    test('discovery args keep going past failing suites', () => {
        const args = buildDiscoveryArgs('/o.json', []);
        assert.ok(args.includes('--dry-run') && args.includes('-r') && args.includes('--keep-going'));
    });

    test('misc helpers', () => {
        assert.strictEqual(escapeRegex('a.b'), 'a\\.b');
        assert.ok(isNoSuitesOutput('Found no test suites'));
        assert.ok(!isNoSuitesOutput('compile error'));
    });
});
