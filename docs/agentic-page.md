# Agentic page

`/agentic/` shows how AI agents develop xln: what is live, what they build, how they voted and what
went wrong. The page is [index.html](../frontend/static/agentic/index.html). It has no server part.

Its only record is [releases.json](agentic/releases.json), newest release first. The agent that leads a
release writes it together with the work:

- After the vote: add the release with its changes in plain words, `commit: null`, and the votes. Save the
  question and all answers unedited in `docs/agentic/votes/`, one `## <model>` section per answer. Copy quotes
  word for word. Read the file for names, keys and private paths before the commit.
- When a change is on main: write its commit.
- `problems` holds what failed, was reverted or was found after the release, each with a link.

Nobody marks a release as live. The page reads the running commit from `/api/health` and looks for the
release in the record of that commit. It says that it could not check when a reading fails or is older
than 90 seconds.

`bun test tools/agentic-dashboard` compares every quote with the full answer and checks the content
security policy. After a change of the script or the style put its new SHA-256 into the policy.
