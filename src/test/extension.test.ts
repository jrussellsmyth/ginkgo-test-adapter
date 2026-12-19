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

	test('CodeLens provider is registered', async () => {
		// Activation is lazy (onLanguage / onStartupFinished), so activate explicitly
		// instead of racing the host's startup.
		const ext = vscode.extensions.getExtension('jrussellsmyth.ginkgo-test-adapter');
		assert.ok(ext, 'extension should be installed in the test host');
		await ext.activate();

		// Check that commands are registered
		const commands = await vscode.commands.getCommands(true);
		assert.ok(commands.includes('ginkgo-test-adapter.runTest'), 'runTest command should be registered');
		assert.ok(commands.includes('ginkgo-test-adapter.debugTest'), 'debugTest command should be registered');
	});
});
