import type { Server } from "bun";
import { join } from "node:path";
import index from "../web/index.html";
import { openDb, orchestraHome } from "./db.ts";
import { publishEvent, startServer } from "./http.ts";
import { runAgent } from "./runtimes.ts";
import { createScheduler } from "./scheduler.ts";
import { createGitHub } from "./github.ts";
import { createIntake } from "./intake.ts";
import { createFeedback } from "./feedback.ts";

const db = openDb();
db.failInterrupted();

let server: Server | undefined;
const github = createGitHub();
const scheduler = createScheduler({
  db,
  runAgent,
  github,
  worktreeRoot: join(orchestraHome(), "worktrees"),
  publish: (runId, ev) => server && publishEvent(server, runId, ev),
});

const intake = createIntake({ db, scheduler, github });
intake.start();
createFeedback({ db, scheduler, github }).start();

server = startServer({
  db,
  scheduler,
  intake,
  runAgent,
  index,
  port: Number(process.env.PORT ?? 4321),
  development: process.env.NODE_ENV !== "production",
});

console.log(`🎼 Orchestra running at http://127.0.0.1:${server.port}`);

// Preview commands have their own process groups and must not survive Orchestra.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await scheduler.shutdownPreviews();
    process.exit(0);
  });
}
