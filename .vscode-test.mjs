import { defineConfig } from '@vscode/test-cli';

export default defineConfig({
	files: 'out/test/**/*.test.js',
	// Extension activation on a cold CI runner can exceed mocha's 2s default.
	mocha: { timeout: 30000 },
});
