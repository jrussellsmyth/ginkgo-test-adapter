import * as assert from 'assert';

// You can import and use all API from the 'vscode' module
// as well as import your extension to test it
import * as vscode from 'vscode';
// import * as myExtension from '../../extension';

suite('Extension Test Suite', () => {
	vscode.window.showInformationMessage('Start all tests.');

	test('Sample test', () => {
		assert.strictEqual(-1, [1, 2, 3].indexOf(5));
		assert.strictEqual(-1, [1, 2, 3].indexOf(0));
	});

	const extensionId = 'jrussellsmyth.ginkgo-test-adapter';
	const expectedCommands = [
		'ginkgo-test-adapter.runTest',
		'ginkgo-test-adapter.debugTest',
		'ginkgo-test-adapter.refreshTests',
	];

	test('Commands are contributed in the manifest', () => {
		const ext = vscode.extensions.getExtension(extensionId);
		assert.ok(ext, 'extension should be installed in the test host');
		const contributed = (ext.packageJSON.contributes.commands as { command: string }[]).map((c) => c.command);
		for (const cmd of expectedCommands) {
			assert.ok(contributed.includes(cmd), `${cmd} should be contributed`);
		}
	});

	test('Commands are registered at runtime', async function () {
		// On the headless CI runner `activate()` hangs (it did not resolve within 30s; the golang.go
		// dependency is the suspected cause), so only check live registration locally.
		if (process.env.CI) {
			this.skip();
		}
		const ext = vscode.extensions.getExtension(extensionId);
		assert.ok(ext, 'extension should be installed in the test host');
		await ext.activate();

		const commands = await vscode.commands.getCommands(true);
		for (const cmd of expectedCommands) {
			assert.ok(commands.includes(cmd), `${cmd} should be registered`);
		}
	});
});
