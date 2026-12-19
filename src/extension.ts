// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import * as vscode from 'vscode';
import { GinkgoTestController } from './ginkgoTestController';
import { GinkgoCodeLensProvider } from './ginkgoCodeLensProvider';

/**
 * Activate the VS Code extension.
 *
 * Logs activation to the console, instantiates the Ginkgo test controller (passing the
 * provided extension context), and registers runTest and debugTest commands.
 * The command's disposable is added to context.subscriptions so it will be cleaned up 
 * when the extension is deactivated.
 *
 * @param context - The extension context provided by VS Code, used to register disposables
 *                  and persist extension state across activation sessions.
 */
export function activate(context: vscode.ExtensionContext) {
	console.log('Ginkgo Test Adapter active');
	try {

	// start test controller
	const controller = new GinkgoTestController(context);

	// Create and register CodeLens provider
	const codeLensProvider = new GinkgoCodeLensProvider(controller);
	context.subscriptions.push(
		codeLensProvider,
		vscode.languages.registerCodeLensProvider(
			{ language: 'go', pattern: '**/*_test.go' },
			codeLensProvider
		)
	);

	// Run/debug a single test item from a CodeLens; shown as a cancellable notification.
	const runFromLens = (profile: vscode.TestRunProfile, title: string) =>
		async (testItem?: vscode.TestItem) => {
			if (!testItem) { return; }
			await vscode.window.withProgress(
				{ location: vscode.ProgressLocation.Notification, title, cancellable: true },
				(_progress, token) => controller.runHandler(new vscode.TestRunRequest([testItem], [], profile), token)
			);
		};

	context.subscriptions.push(
		vscode.commands.registerCommand('ginkgo-test-adapter.runTest', (item?: vscode.TestItem) =>
			runFromLens(controller.runProfile, `Ginkgo: running ${item?.label ?? 'test'}`)(item)),
		vscode.commands.registerCommand('ginkgo-test-adapter.debugTest', (item?: vscode.TestItem) =>
			runFromLens(controller.debugProfile, `Ginkgo: debugging ${item?.label ?? 'test'}`)(item)),
	);

	// Register refresh tests command
	context.subscriptions.push(
		vscode.commands.registerCommand('ginkgo-test-adapter.refreshTests', async () => {
			await controller.refresh();
		})
	);

	// Refresh code lenses when tests are discovered
	controller.onDidDiscoverTests = () => {
		codeLensProvider.refresh();
	};

	context.subscriptions.push(controller);
	} catch (e) {
		vscode.window.showErrorMessage(`Ginkgo Test Adapter failed to activate: ${String(e)}`);
		console.error('Ginkgo Test Adapter activation error:', e);
		throw e;
	}
}

export function deactivate() {}
