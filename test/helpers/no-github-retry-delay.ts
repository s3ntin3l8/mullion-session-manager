// Import for side effect in a suite whose GitHub calls fail on purpose (or hit
// a fetch mock that rejects unknown URLs): each such GET otherwise waits through
// the real 250 ms + 500 ms retry pauses. The retries themselves still happen.
// Module state is per test file, so this never reaches another suite. Do not
// import it in a suite that asserts the delay, or that mocks github-fetch.js.
import { setGitHubRetryBaseMsForTests } from "../../src/services/github-fetch.js";

setGitHubRetryBaseMsForTests(0);
