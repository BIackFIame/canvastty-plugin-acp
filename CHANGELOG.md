# Changelog

## 0.1.1

- Target CanvasTTY 2.0.0, declare the CanvasTTY platform and document installation and integration checks.
- The bundled base protection code follows CanvasTTY v2.0.0 (e007632).

## Earlier development notes

### What you'll notice

- A permission request with a large tool input is still checked against its real command, working folder and target path; one too large to check is rejected instead of being shown without a check.
- Long conversations stay usable: request ids no longer run out, the transcript keeps your whole prompt, and a permission you have not answered yet is never pushed out of the transcript.
- Streamed answers no longer get slower as they grow: agent frames arriving in chunks are joined once instead of being copied again on every chunk, and saved keys are masked only in the new tail of the answer, not the whole text each time.
- Starting several conversations at once can no longer pass the limit of 8.
- Each conversation shows "profile: agent's own config": CanvasTTY's launch profiles and hooks do not apply to ACP agents.
- A CanvasTTY that is slow to read no longer makes the service's memory grow without limit.

### Permission checks

- Tool input over the 16 KiB bound keeps its `command`, `args`, `cwd` and path fields, so base protection sees the target of an edit or move and the cwd of a command; a request whose command or target is itself too large to check is denied. The permission view lists input paths too.
- Base protection copy refreshed from the core (unknown targets, shell variables, `tar -C`, git aliases and config commands, CanvasTTY's own private data) and checked against a shared fixture of every case of the core's base-protection tests.

### Conversations

- A start reserves its conversation slot before it reads the saved key; a closing conversation counts until its agent has stopped.
- The agent's request ids are tracked only while unanswered.
- The transcript keeps the whole prompt as sent; dropping the oldest items never drops a waiting permission (service and page).
- The page clears only the prompt it sent, takes a session snapshot only when it is newer than what events already gave it, and drops conversations the service no longer lists.
- Streamed answers masked incrementally, with the same result as masking the whole text.

### Service transport

- Host calls fail after 30 s and past 64 in flight; all pending calls fail when the host closes the connection.
- Incoming frames are cut from raw bytes at the host's 1 MiB limit; an oversized frame is skipped to its newline. Requests beyond 64 running handlers are answered busy.
- A frame over 1 MiB is never written (an answer becomes an error, a host call fails, an event is dropped with a warning). While the host is not reading, frames wait for `drain` and waiting events and logs are capped at 8 MiB, oldest first; answers and host calls are never dropped.
- On shutdown or end of input the service takes no new work and lets running handlers answer during a short drain.
