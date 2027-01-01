import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { IssueIntakeEditor } from "../src/web/components/IssueIntake.tsx";

test("intake controls are plain buttons, not a form nested in the new-run form", () => {
  const html = renderToStaticMarkup(<form><IssueIntakeEditor workdir="/w" team={undefined} checkCommand="" limits={{ maxDurationMs: 60_000, maxAgentCalls: 5 }} /></form>);
  expect(html.match(/<form/g)).toHaveLength(1);
  expect(html).not.toContain('type="submit"');
  expect(html).toContain("Work from GitHub issues");
});
