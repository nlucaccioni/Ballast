const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  { ignores: ['dist/**', 'out/**', 'node_modules/**'] },
  js.configs.recommended,
  {
    rules: {
      // `catch {}` blocks that intentionally swallow (a malformed URL, a
      // destroyed view, ...) are common here and always carry a comment.
      'no-empty': ['error', { allowEmptyCatch: true }],
      // ignoreRestSiblings: `const { actions, ...rest } = options` is how
      // a property gets dropped on purpose.
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true }],
    },
  },
  // Main process, shared CommonJS modules, and the tests.
  {
    files: ['src/main/**/*.js', 'src/renderer/shared/**/*.js', 'test/**/*.js', 'eslint.config.js'],
    languageOptions: { sourceType: 'commonjs', globals: globals.node },
  },
  // Preloads: CommonJS with both Node-ish (require, process) and page
  // globals. Functions passed to contextBridge.executeInMainWorld run in
  // the page, so browser globals are legitimately used there too.
  {
    files: ['src/preload/**/*.js'],
    languageOptions: { sourceType: 'commonjs', globals: { ...globals.node, ...globals.browser } },
  },
  // Overlay and sidebar pages: plain classic scripts, no bundler.
  {
    files: ['src/renderer/**/*.js'],
    ignores: ['src/renderer/shared/**'],
    languageOptions: { sourceType: 'script', globals: globals.browser },
    // Each page is its own window, so a top-level `function close()` or
    // `find()` shadowing window.close/find is deliberate, not a clash.
    rules: { 'no-redeclare': ['error', { builtinGlobals: false }] },
  },
];
