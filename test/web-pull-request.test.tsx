import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { PullRequestState, Run } from "../src/shared/types.ts";
import { PullRequest } from "../src/web/components/PullRequest.tsx";

const accepted = "a".repeat(40);
const render = (pullRequest: PullRequestState | null, acceptedCommit = accepted) =>
  renderToStaticMarkup(<PullRequest run={{ id: "r1", branch: "orchestra/r1", acceptedCommit, pullRequest } as Run} />);
const published = (commit: string): PullRequestState => ({ status: "published", repository: "acme/app", number: 5, url: "https://github.com/acme/app/pull/5", base: "main", commit, error: null, updatedAt: 1 });

test("offers to open a pull request for an unpublished run", () => {
  const html = render(null);
  expect(html).toContain("Open pull request");
  expect(html).toContain("Open as a draft");
  expect(html).toContain("orchestra/r1");
});

test("links the open pull request and offers an update only once a newer build is accepted", () => {
  const current = render(published(accepted));
  expect(current).toContain("Pull request open");
  expect(current).toContain('href="https://github.com/acme/app/pull/5"');
  expect(current).not.toContain("<button");

  const behind = render(published("b".repeat(40)));
  expect(behind).toContain("Earlier revision");
  expect(behind).toContain("Update pull request");
  expect(behind).not.toContain("Open as a draft");
});

test("shows why publishing failed, with a retry", () => {
  const html = render({ ...published(accepted), status: "failed", number: null, url: null, error: "The project has no git remote." });
  expect(html).toContain("Publishing failed: The project has no git remote.");
  expect(html).toContain("Open pull request");
});
