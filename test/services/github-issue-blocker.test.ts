import { describe, expect, it } from "vitest";
import { addIssueBlockedBy, getIssueClosure } from "../../src/services/github-issue-blocker.js";
import { fetchMock, jsonResponse, useGithubWriteFetch } from "../helpers/github-write-fetch.js";

describe("github-issue-blocker", () => {
  useGithubWriteFetch();

  it("reads an issue's id, state, reason and pull-request-ness from GET /issues/:number", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { id: 77, state: "closed", state_reason: "completed" }),
    );

    const closure = await getIssueClosure("tok", "o", "r", 4083);

    expect(closure).toEqual({
      id: 77,
      state: "closed",
      stateReason: "completed",
      isPullRequest: false,
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/repos\/o\/r\/issues\/4083$/);
    expect((init?.method ?? "GET").toUpperCase()).toBe("GET");
  });

  it("flags a pull request", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 1, state: "open", pull_request: {} }));
    expect((await getIssueClosure("tok", "o", "r", 5)).isPullRequest).toBe(true);
  });

  it("POSTs the blocker's numeric id to the dependencies endpoint", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, {}));

    await addIssueBlockedBy("tok", "o", "r", 500, 77);

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/repos\/o\/r\/issues\/500\/dependencies\/blocked_by$/);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ issue_id: 77 });
  });
});
