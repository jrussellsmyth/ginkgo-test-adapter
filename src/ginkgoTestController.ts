import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { constants } from './constants';
import {
    RunKind,
    RunOutcome,
    SpecReport,
    SuiteJson,
    buildDiscoveryArgs,
    buildRunArgs,
    classifyOutcome,
    describeOutcome,
    indexReports,
    isNoSuitesOutput,
    makeContainerKey,
    makeLeafKey,
    resolveSuiteKey,
    specResult,
} from './ginkgoLogic';

export type FullTestItemMeta = {
    type: 'suite' | 'container' | 'leaf';
    suiteKey: string;
    /** Absolute directory of the suite's package. */
    suitePath: string;
    itemLabel?: string;
    containerPath?: string[];
    file?: string;
    line?: number;
    leafText?: string;
    leafKey?: string;
    containerKey?: string;
};

type RunTarget = {
    kind: RunKind;
    /** Items whose results are reported (root items for an 'all' run). */
    items: vscode.TestItem[];
    cwd: string;
    meta?: FullTestItemMeta;
};

/** Marks spec ids so a container and a spec with the same text never share an id. */
const LEAF_ID_MARK = '\u2022';

export class GinkgoTestController {
    controller: vscode.TestController;
    watcher: vscode.FileSystemWatcher;
    outputChannel: vscode.OutputChannel;
    itemMeta = new WeakMap<vscode.TestItem, FullTestItemMeta | undefined>();
    context: vscode.ExtensionContext;
    onDidDiscoverTests?: () => void;
    runProfile: vscode.TestRunProfile;
    debugProfile: vscode.TestRunProfile;

    private _changeDebounceTimer: ReturnType<typeof setTimeout> | undefined = undefined;
    private _discoveryLoop: Promise<void> | undefined = undefined;
    private _discoveryPending = false;
    private _disposed = false;
    private _activeProcs = new Set<cp.ChildProcess>();
    private _disposables: vscode.Disposable[] = [];
    /** Workspace folders we already warned about, so a broken setup doesn't pop up on every save. */
    private _warnedWorkspaces = new Set<string>();

    constructor(context: vscode.ExtensionContext) {
        this.context = context;
        this.outputChannel = vscode.window.createOutputChannel('Ginkgo Test Adapter');
        this.controller = vscode.tests.createTestController('ginkgo', 'Ginkgo');

        this.controller.resolveHandler = async (item) => {
            if (!item) {
                // root: discover workspace packages with *_test.go
                await this.scheduleDiscovery();
            }
        };

        this.runProfile = this.controller.createRunProfile('Run', vscode.TestRunProfileKind.Run, this.runHandler.bind(this));
        this.debugProfile = this.controller.createRunProfile('Debug', vscode.TestRunProfileKind.Debug, this.runHandler.bind(this), true);

        this.watcher = vscode.workspace.createFileSystemWatcher('**/*_test.go');
        this.watcher.onDidChange((uri) => this.onTestsChanged(uri));
        this.watcher.onDidCreate((uri) => this.onTestsChanged(uri));
        this.watcher.onDidDelete((uri) => this.onTestsChanged(uri));

        this._disposables.push(
            vscode.workspace.onDidChangeConfiguration((e) => {
                if (e.affectsConfiguration(constants.configurationSection)) {
                    this.scheduleDiscovery();
                }
            }),
            vscode.workspace.onDidChangeWorkspaceFolders(() => { this.scheduleDiscovery(); }),
        );
    }

    // Configuration helpers
    getGinkgoPath(): string {
        const config = vscode.workspace.getConfiguration(constants.configurationSection);
        return config.get<string>('ginkgoPath', constants.defaultGinkgoPath);
    }

    getEnvironmentVariables(): Record<string, string> {
        const config = vscode.workspace.getConfiguration(constants.configurationSection);
        return config.get<Record<string, string>>('environmentVariables', constants.defaultEnvironmentVariables);
    }

    getBuildTags(): string[] {
        const config = vscode.workspace.getConfiguration(constants.configurationSection);
        return config.get<string[]>('buildTags', constants.defaultBuildTags);
    }

    dispose(): void {
        this._disposed = true;
        if (this._changeDebounceTimer !== undefined) {
            clearTimeout(this._changeDebounceTimer);
            this._changeDebounceTimer = undefined;
        }
        for (const p of this._activeProcs) {
            try { p.kill(); } catch { }
        }
        this._activeProcs.clear();
        this._disposables.forEach((d) => { try { d.dispose(); } catch { } });
        this._disposables = [];
        try { this.watcher.dispose(); } catch { }
        try { this.controller.dispose(); } catch { }
        try { this.outputChannel.dispose(); } catch { }
    }

    // ---- discovery scheduling ----------------------------------------------------

    onTestsChanged(_uri: vscode.Uri) {
        // Debounce: a burst of rapid saves collapses into a single discovery run.
        if (this._changeDebounceTimer !== undefined) {
            clearTimeout(this._changeDebounceTimer);
        }
        this._changeDebounceTimer = setTimeout(() => {
            this._changeDebounceTimer = undefined;
            this.scheduleDiscovery();
        }, 500);
    }

    /**
     * Single-flight discovery. If a pass is running, another is queued (at most one) and the
     * returned promise resolves once the queue drains. Never rejects.
     */
    scheduleDiscovery(): Promise<void> {
        if (this._discoveryLoop) {
            this._discoveryPending = true;
            return this._discoveryLoop;
        }
        this._discoveryLoop = (async () => {
            // Ensure `_discoveryLoop` is assigned before the first pass can finish.
            await Promise.resolve();
            try {
                do {
                    this._discoveryPending = false;
                    try {
                        await this.discoverWorkspace();
                    } catch (e) {
                        this.outputChannel.appendLine(`Discovery failed unexpectedly: ${String(e)}`);
                    }
                } while (this._discoveryPending && !this._disposed);
            } finally {
                this._discoveryLoop = undefined;
            }
        })();
        return this._discoveryLoop;
    }

    /** Explicitly refresh the workspace tests. */
    async refresh() {
        this.outputChannel.appendLine('Manual refresh triggered.');
        await this.scheduleDiscovery();
    }

    // ---- discovery -----------------------------------------------------------------

    async discoverWorkspace() {
        if (this._disposed) { return; }
        this.outputChannel.appendLine('Starting workspace discovery...');
        const seenSuiteIds = new Set<string>();
        const failedWorkspaces = new Set<string>();
        const workspaceFolders = vscode.workspace.workspaceFolders || [];

        if (workspaceFolders.length === 0) {
            this.outputChannel.appendLine('No workspace folders found.');
        }

        this.controller.items.forEach((i) => { i.busy = true; });

        try {
            for (const ws of workspaceFolders) {
                const result = await this.loadWorkspaceTests(ws);
                result.suiteIds.forEach((id) => seenSuiteIds.add(id));
                if (!result.ok) { failedWorkspaces.add(ws.uri.fsPath); }
            }

            // Remove suites that disappeared, but never from a workspace whose discovery failed:
            // a compile error must not wipe the tree.
            const toDelete: string[] = [];
            this.controller.items.forEach((i) => {
                if (seenSuiteIds.has(i.id)) { return; }
                const owner = i.uri ? vscode.workspace.getWorkspaceFolder(i.uri) : undefined;
                if (owner && failedWorkspaces.has(owner.uri.fsPath)) { return; }
                toDelete.push(i.id);
            });
            toDelete.forEach((id) => this.controller.items.delete(id));
            this.outputChannel.appendLine(`Workspace discovery finished. Found ${seenSuiteIds.size} suites.`);
        } finally {
            this.controller.items.forEach((i) => { i.busy = false; });
        }

        if (this.onDidDiscoverTests) {
            this.onDidDiscoverTests();
        }
    }

    /** Run `ginkgo run --dry-run` for a workspace folder and build the suite tree from the report. */
    async loadWorkspaceTests(ws: vscode.WorkspaceFolder): Promise<{ suiteIds: string[]; ok: boolean }> {
        const suiteIds: string[] = [];
        const cwd = ws.uri.fsPath;
        const ginkgoPath = this.getGinkgoPath();
        const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ginkgo-discovery-'));
        const outJson = path.join(outDir, 'report.json');
        const args = buildDiscoveryArgs(outJson, this.getBuildTags());

        this.outputChannel.appendLine(`Loading tests for workspace ${ws.name}: ${ginkgoPath} ${args.join(' ')}`);

        let collected = '';
        try {
            const outcome = await this.spawnProcess(ginkgoPath, args, {
                cwd,
                onOutput: (s) => { collected += s; this.outputChannel.append(s); },
            });

            const hasReport = fs.existsSync(outJson);
            if (outcome.spawnError) {
                this.reportDiscoveryFailure(ws, outcome.spawnError);
                return { suiteIds, ok: false };
            }
            if (!hasReport) {
                if (outcome.code === 0 || isNoSuitesOutput(collected)) {
                    this._warnedWorkspaces.delete(cwd);
                    return { suiteIds, ok: true };
                }
                this.reportDiscoveryFailure(ws, describeOutcome(outcome));
                return { suiteIds, ok: false };
            }

            let reports: SuiteJson[];
            try {
                reports = JSON.parse(fs.readFileSync(outJson, 'utf8')) as SuiteJson[];
            } catch (e) {
                this.reportDiscoveryFailure(ws, `could not parse the ginkgo report: ${String(e)}`);
                return { suiteIds, ok: false };
            }

            for (const report of reports) {
                suiteIds.push(this.buildSuite(ws, report));
            }

            // A non-zero exit with a usable report (e.g. one suite failed to compile under --keep-going)
            // keeps what we found, but the workspace is flagged so missing suites aren't deleted.
            if (outcome.code !== 0) {
                this.reportDiscoveryFailure(ws, `ginkgo exited with code ${outcome.code}; some suites may be missing`);
                return { suiteIds, ok: false };
            }
            this._warnedWorkspaces.delete(cwd);
            return { suiteIds, ok: true };
        } finally {
            try { fs.rmSync(outDir, { recursive: true, force: true }); } catch { }
        }
    }

    private reportDiscoveryFailure(ws: vscode.WorkspaceFolder, message: string) {
        const full = `Ginkgo discovery failed for ${ws.name}: ${message}`;
        this.outputChannel.appendLine(full);
        const key = ws.uri.fsPath;
        if (!this._warnedWorkspaces.has(key)) {
            this._warnedWorkspaces.add(key);
            vscode.window.showWarningMessage(`${full}. See the "Ginkgo Test Adapter" output for details.`);
        }
    }

    /** Build or update the tree for one suite report. Returns the suite item id. */
    buildSuite(ws: vscode.WorkspaceFolder, report: SuiteJson): string {
        const suitePath = resolveSuiteKey(ws.uri.fsPath, report.SuitePath);
        const suiteKey = suitePath;
        const suiteLabel = report.SuiteDescription;
        const suiteId = `${suitePath}::${suiteLabel}`;

        let suiteItem = this.controller.items.get(suiteId);
        if (!suiteItem) {
            suiteItem = this.controller.createTestItem(suiteId, suiteLabel, vscode.Uri.file(suitePath));
            suiteItem.range = new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 0));
            this.controller.items.add(suiteItem);
        }
        this.itemMeta.set(suiteItem, { type: 'suite', suiteKey, suitePath, itemLabel: suiteLabel });
        suiteItem.busy = true;

        try {
            const seenIds = new Set<string>();

            for (const spec of report.SpecReports || []) {
                const hierarchy = spec.ContainerHierarchyTexts || [];
                const locations = spec.ContainerHierarchyLocations || [];
                const containerPath: string[] = [];
                // Walk down creating containers; the chain replaces any id-splitting ancestor lookup.
                let parent: vscode.TestItem = suiteItem;

                for (let i = 0; i < hierarchy.length; i++) {
                    const name = hierarchy[i];
                    const loc = locations[i] || {};
                    const file = loc.FileName || suitePath;
                    const line = loc.LineNumber || 1;
                    containerPath.push(name);

                    const containerId = `${parent.id}::${name}`;
                    seenIds.add(containerId);
                    let node = parent.children.get(containerId);
                    if (!node) {
                        node = this.controller.createTestItem(containerId, name, vscode.Uri.file(file));
                        parent.children.add(node);
                    }
                    node.range = new vscode.Range(new vscode.Position(line - 1, 0), new vscode.Position(line - 1, 0));
                    this.itemMeta.set(node, {
                        type: 'container', itemLabel: name, suiteKey, suitePath,
                        containerPath: [...containerPath], file, line,
                        containerKey: makeContainerKey(suiteKey, containerPath),
                    });
                    parent = node;
                }

                const leaf = spec.LeafNodeText || 'unnamed';
                const loc = spec.LeafNodeLocation || {};
                const file = loc.FileName || suitePath;
                const line = loc.LineNumber || 1;

                // Specs with identical text in one container get distinct ids.
                const baseId = `${parent.id}::${LEAF_ID_MARK}${leaf}`;
                let specId = baseId;
                for (let n = 2; seenIds.has(specId); n++) { specId = `${baseId} #${n}`; }
                seenIds.add(specId);

                let item = parent.children.get(specId);
                if (!item) {
                    item = this.controller.createTestItem(specId, leaf, vscode.Uri.file(file));
                    parent.children.add(item);
                }
                item.range = new vscode.Range(new vscode.Position(line - 1, 0), new vscode.Position(line - 1, 0));
                this.itemMeta.set(item, {
                    type: 'leaf', itemLabel: leaf, suiteKey, suitePath,
                    containerPath: [...containerPath], file, line, leafText: leaf,
                    leafKey: makeLeafKey(suiteKey, containerPath, leaf, loc.FileName, loc.LineNumber),
                });
            }

            this.removeStaleChildren(suiteItem, seenIds);
        } finally {
            suiteItem.busy = false;
        }
        return suiteId;
    }

    // Recursively drop children that were not seen in the current discovery pass.
    private removeStaleChildren(parent: vscode.TestItem, seenIds: Set<string>) {
        const toDelete: string[] = [];
        parent.children.forEach((child) => {
            if (!seenIds.has(child.id)) {
                toDelete.push(child.id);
            } else {
                this.removeStaleChildren(child, seenIds);
            }
        });
        toDelete.forEach((id) => parent.children.delete(id));
    }

    // ---- running -------------------------------------------------------------------

    async runHandler(request: vscode.TestRunRequest, token: vscode.CancellationToken) {
        const run = this.controller.createTestRun(request);
        const isDebug = request.profile?.kind === vscode.TestRunProfileKind.Debug;
        try {
            for (const target of this.planTargets(request, isDebug)) {
                if (token.isCancellationRequested) { break; }
                await this.executeTarget(target, run, token, isDebug);
            }
        } finally {
            run.end();
        }
    }

    /**
     * Turn a run request into process invocations: honours `exclude`, drops items already covered by an
     * included ancestor, and collapses a plain "run all" into one `ginkgo run -r` per workspace folder.
     */
    private planTargets(request: vscode.TestRunRequest, isDebug: boolean): RunTarget[] {
        const excluded = new Set((request.exclude || []).map((i) => i.id));
        const isExcluded = (item: vscode.TestItem): boolean => {
            for (let cur: vscode.TestItem | undefined = item; cur; cur = cur.parent) {
                if (excluded.has(cur.id)) { return true; }
            }
            return false;
        };

        const roots: vscode.TestItem[] = [];
        this.controller.items.forEach((i) => roots.push(i));

        if (!request.include && !isDebug && excluded.size === 0) {
            const byWorkspace = new Map<string, vscode.TestItem[]>();
            for (const root of roots) {
                const ws = root.uri ? vscode.workspace.getWorkspaceFolder(root.uri) : undefined;
                const key = ws?.uri.fsPath;
                if (!key) { continue; }
                byWorkspace.set(key, [...(byWorkspace.get(key) || []), root]);
            }
            return [...byWorkspace.entries()].map(([cwd, items]) => ({ kind: 'all' as const, items, cwd }));
        }

        const wanted = (request.include ? [...request.include] : roots).filter((i) => !isExcluded(i));
        const wantedIds = new Set(wanted.map((i) => i.id));
        const targets: RunTarget[] = [];
        for (const item of wanted) {
            let covered = false;
            for (let p = item.parent; p; p = p.parent) {
                if (wantedIds.has(p.id)) { covered = true; break; }
            }
            if (covered) { continue; }
            const meta = this.itemMeta.get(item);
            if (!meta) { continue; }
            targets.push({ kind: meta.type, items: [item], cwd: meta.suitePath, meta });
        }
        return targets;
    }

    private async executeTarget(target: RunTarget, run: vscode.TestRun, token: vscode.CancellationToken, isDebug: boolean) {
        target.items.forEach((i) => run.started(i));

        const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ginkgo-run-'));
        const outJson = path.join(outDir, 'report.json');
        try {
            const args = buildRunArgs({
                kind: target.kind,
                outJson,
                isDebug,
                buildTags: this.getBuildTags(),
                file: target.meta?.file,
                line: target.meta?.line,
            });
            const label = target.items.length === 1 ? target.items[0].label : `${target.items.length} suites`;

            const outcome = isDebug
                ? await this.runDebugSession(target, label, args, run, token)
                : await this.runGinkgo(target, args, run, token);

            const hasReport = fs.existsSync(outJson);
            let index = new Map<string, SpecReport[]>();
            if (hasReport) {
                try {
                    const reports = JSON.parse(fs.readFileSync(outJson, 'utf8')) as SuiteJson[];
                    index = indexReports(reports, this.workspacePathFor(target));
                } catch (e) {
                    this.appendOutput(run, 'Failed parsing ginkgo JSON: ' + String(e) + '\r\n');
                    target.items.forEach((i) => run.errored(i, new vscode.TestMessage('Failed parsing ginkgo JSON: ' + String(e))));
                    return;
                }
            }

            switch (classifyOutcome(outcome, hasReport)) {
                case 'cancelled':
                    target.items.forEach((i) => run.skipped(i));
                    break;
                case 'error': {
                    const msg = describeOutcome(outcome);
                    this.appendOutput(run, msg + '\r\n');
                    target.items.forEach((i) => run.errored(i, new vscode.TestMessage(msg)));
                    break;
                }
                default: {
                    const used = new Map<string, number>();
                    target.items.forEach((i) => this.reportItem(i, index, used, run));
                }
            }
        } catch (e) {
            const msg = 'Run failed: ' + String(e);
            this.appendOutput(run, msg + '\r\n');
            target.items.forEach((i) => run.errored(i, new vscode.TestMessage(msg)));
        } finally {
            try { fs.rmSync(outDir, { recursive: true, force: true }); } catch { }
        }
    }

    private workspacePathFor(target: RunTarget): string {
        const uri = target.items[0]?.uri;
        const ws = uri ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
        return ws?.uri.fsPath || target.cwd;
    }

    private async runGinkgo(target: RunTarget, args: string[], run: vscode.TestRun, token: vscode.CancellationToken): Promise<RunOutcome> {
        const ginkgoPath = this.getGinkgoPath();
        this.appendOutput(run, `${ginkgoPath} ${args.join(' ')}\r\n\r\n`);
        return this.spawnProcess(ginkgoPath, args, {
            cwd: target.cwd,
            token,
            onOutput: (s) => this.appendOutput(run, s.replace(/\r?\n/g, '\r\n')),
        });
    }

    /** Start a Go debug session and wait for it to end. Resolves with a cancelled outcome if the token fires. */
    private async runDebugSession(target: RunTarget, label: string, args: string[], run: vscode.TestRun, token: vscode.CancellationToken): Promise<RunOutcome> {
        const dbgName = `Ginkgo Debug ${Date.now()}`;
        const buildTags = this.getBuildTags();
        const env = { ...process.env, ...this.getEnvironmentVariables() };
        const wf = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(target.cwd));

        const debugConfig: vscode.DebugConfiguration = {
            name: dbgName,
            type: 'go',
            request: 'launch',
            mode: 'test',
            program: target.cwd,
            args,
            cwd: target.cwd,
            env,
        };
        if (buildTags.length > 0) {
            debugConfig.buildFlags = `-tags=${buildTags.join(',')}`;
        }

        this.appendOutput(run, `debugging: ${label} ${args.join(' ')}\r\n\r\n`);

        let session: vscode.DebugSession | undefined;
        let cancelled = false;
        const subs: vscode.Disposable[] = [];
        try {
            const ended = new Promise<void>((resolve) => {
                subs.push(vscode.debug.onDidStartDebugSession((s) => { if (s.name === dbgName) { session = s; } }));
                subs.push(vscode.debug.onDidTerminateDebugSession((s) => { if (s.name === dbgName) { resolve(); } }));
                subs.push(token.onCancellationRequested(async () => {
                    cancelled = true;
                    // Await the stop so the session has finished before we return.
                    try { await vscode.debug.stopDebugging(session); } catch { }
                    resolve();
                }));
            });

            const started = await vscode.debug.startDebugging(wf, debugConfig);
            if (!started) {
                return { code: null, signal: null, cancelled: false, spawnError: 'Debug session failed to start' };
            }
            await ended;
            // A debug session has no exit code; success/failure comes from the report.
            return { code: 0, signal: null, cancelled };
        } catch (e) {
            return { code: null, signal: null, cancelled: false, spawnError: 'Build or debug failed: ' + String(e) };
        } finally {
            subs.forEach((s) => s.dispose());
        }
    }

    /**
     * Record results for an item and everything under it. Returns the aggregate state so parents can
     * be derived from their leaves. Specs missing from the report are marked skipped, never passed.
     */
    private reportItem(item: vscode.TestItem, index: Map<string, SpecReport[]>, used: Map<string, number>, run: vscode.TestRun): 'passed' | 'failed' | 'skipped' {
        const meta = this.itemMeta.get(item);

        if (meta?.type === 'leaf') {
            const key = meta.leafKey || '';
            const reports = index.get(key);
            if (!reports || reports.length === 0) {
                run.skipped(item);
                return 'skipped';
            }
            const n = used.get(key) || 0;
            used.set(key, n + 1);
            const spec = reports[Math.min(n, reports.length - 1)];
            const result = specResult(spec.State);
            const duration = spec.RunTime ? spec.RunTime / 1e6 : undefined;
            if (result === 'passed') { run.passed(item, duration); }
            else if (result === 'skipped') { run.skipped(item); }
            else { run.failed(item, this.failureMessage(spec), duration); }
            return result;
        }

        let agg: 'passed' | 'failed' | 'skipped' = 'skipped';
        for (const [, child] of item.children) {
            const r = this.reportItem(child, index, used, run);
            if (r === 'failed') { agg = 'failed'; }
            else if (r === 'passed' && agg !== 'failed') { agg = 'passed'; }
        }
        if (agg === 'failed') { run.failed(item, new vscode.TestMessage('One or more child tests failed')); }
        else if (agg === 'passed') { run.passed(item); }
        else { run.skipped(item); }
        return agg;
    }

    private failureMessage(spec: SpecReport): vscode.TestMessage {
        const text = spec.Failure?.Message || `Spec ${spec.State || 'failed'}`;
        const msg = new vscode.TestMessage(text);
        const loc = spec.Failure?.Location;
        if (loc?.FileName && loc.LineNumber) {
            msg.location = new vscode.Location(vscode.Uri.file(loc.FileName), new vscode.Position(loc.LineNumber - 1, 0));
        }
        return msg;
    }

    // ---- helpers -------------------------------------------------------------------

    /** Write to both the test run output and the persistent output channel. */
    appendOutput(run: vscode.TestRun, msg: string) {
        run.appendOutput(msg);
        this.outputChannel.append(msg.replace(/\r\n/g, '\n'));
    }

    /**
     * Spawn a process and always resolve with how it ended (never rejects). Tracks the process so
     * `dispose()` can kill it, and kills it when the token is cancelled.
     */
    spawnProcess(cmd: string, args: string[], opts: { cwd?: string; token?: vscode.CancellationToken; onOutput?: (s: string) => void }): Promise<RunOutcome> {
        return new Promise<RunOutcome>((resolve) => {
            const env = { ...process.env, ...this.getEnvironmentVariables() };
            let cancelled = false;
            let settled = false;
            let cancelSub: vscode.Disposable | undefined;

            const finish = (outcome: Omit<RunOutcome, 'cancelled'>) => {
                if (settled) { return; }
                settled = true;
                cancelSub?.dispose();
                resolve({ ...outcome, cancelled });
            };

            let proc: cp.ChildProcess;
            try {
                proc = cp.spawn(cmd, args, { cwd: opts.cwd, env });
            } catch (e) {
                finish({ code: null, signal: null, spawnError: `Failed to start '${cmd}': ${String(e)}` });
                return;
            }
            this._activeProcs.add(proc);

            cancelSub = opts.token?.onCancellationRequested(() => {
                cancelled = true;
                try { proc.kill(); } catch { }
            });
            if (opts.token?.isCancellationRequested) {
                cancelled = true;
                try { proc.kill(); } catch { }
            }

            proc.stdout?.on('data', (c) => opts.onOutput?.(String(c)));
            proc.stderr?.on('data', (c) => opts.onOutput?.(String(c)));
            proc.on('error', (e: NodeJS.ErrnoException) => {
                this._activeProcs.delete(proc);
                const message = e.code === 'ENOENT'
                    ? `Command '${cmd}' not found. Make sure it is installed and in your PATH, or set 'ginkgoTestAdapter.ginkgoPath'.`
                    : `Failed to run '${cmd}': ${e.message}`;
                finish({ code: null, signal: null, spawnError: message });
            });
            proc.on('close', (code, signal) => {
                this._activeProcs.delete(proc);
                finish({ code, signal });
            });
        });
    }
}
