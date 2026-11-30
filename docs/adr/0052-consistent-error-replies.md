# 0052: Consistent Error Replies

Status: Accepted, 2026-11-28 (owner's answers, architecture clean-up).

## Context

- Error replies grew by hand, route by route. An unknown audit id was a 404 on some routes and a 400 on others. Some replies carried the raw error text, which can hold file paths or provider wording.
- A request that was too large was a 413 on most routes, but a failed sign-in on the Helper sign-in route.
- A 413 stops reading the body midway. A keep-alive client (every browser, Node's default agent) then waited forever on its next request.

## Decision

- **One pair of helpers** in `routes/audit-common.ts`: `refuse` (one JSON reply: `error`, optional `code`) and `refuseStoreFailure` (an audit store failure to a fixed reply). Every audit route uses them.
- **An unknown or unusable audit id is 404 `ERR_AUDIT_NOT_FOUND`** everywhere, never a 400.
- **A request reply never carries internal error text.** An unexpected failure is a fixed sentence ("Something went wrong on our side. Try again."); the detail goes to the server log.
- **Live updates and the status page** (`failureText` in `runner/src/session/checkup-run.ts`): an error with a typed `ERR_` code keeps its own sentence (sign-in failed, site blocked). Anything else, and `ERR_BROWSER_LAUNCH` (its message can hold file paths), gets a fixed sentence, unless `failureKind` (`@qa/types`, shared with the wizard) knows it (site unreachable, robots.txt, AI key refused, timeout): those keep their redacted text so the wizard can explain them. The redacted detail goes to the server log. This covers the live stream, the status page's last error, Plan updates and comparison jobs.
- **Oversized bodies are 413** with "The request is too large.", on every route including Helper sign-in. A body that is not valid JSON stays 400 (on sign-in it stays a failed sign-in).
- **A reply after an abandoned body closes the connection** (`Connection: close`, in `routes/body.ts`), whatever its status: a 413, or a route that answers 400 for an oversized upload.
- **Word-file refusals keep their own sentences.** The converter throws `DocxRefusedError` for "not a Word file" and "expands to more than 20 MB", so the sender still sees why. Library errors stay in the log.

## Consequences

- No reply or live update leaks a path, key or provider message. The cost: a person sees less detail for unexpected failures, and the log is where to look.
- The wizard reads the code and the text, not the status, so it needed no change.
- `docs/API.md` states these rules.
