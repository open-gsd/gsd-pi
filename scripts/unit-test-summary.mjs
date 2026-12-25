import { after } from 'node:test';

// Register the harness even in files that use standalone assertions. A normal
// exit then emits a file summary, without adding a test to the suite.
after(() => {});
