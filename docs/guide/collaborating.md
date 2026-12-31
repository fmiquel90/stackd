# Comments, audit & shortcuts

## Run comments

Discuss a plan where it is: on the run. Anyone who can see the run can comment.

| To comment on | Do |
|---|---|
| the run as a whole | open the **Discussion** tab and write |
| one resource | comment on it in the **Plan** tab |
| one line of the output | comment on it in the **Logs** tab |

Press <kbd>⌘</kbd>+<kbd>↵</kbd> or <kbd>Ctrl</kbd>+<kbd>Enter</kbd> to post. Every thread is also listed in
the **Discussion** tab, which shows how many are open.

- **Reply** answers a thread. There is one level of replies.
- **Resolve** closes a thread, **Reopen** opens it again.
- **`@name`** notifies that person in the bell: the name is the part of their email before the `@`. Someone
  without access to the run's space is not notified.
- **Ask for review**, on a plan you cannot confirm yourself, prepares a comment that says who can.

!!! note "Comments never block"
    An open thread does not stop anyone from confirming the run. To make a check block, use a
    [hook](hooks.md).

| Action | Who |
|---|---|
| edit | the author |
| resolve, reopen | the author, or an `approver` or `admin` of the run's space |
| delete | the author, or an `admin` of the run's space. A thread with replies: an `admin` only |

Over the API:

```bash
curl -s -X POST localhost:8000/api/v1/runs/$RUN_ID/comments -H "$AUTH" \
  -H 'content-type: application/json' -d '{"body": "Is the NAT gateway meant to go? @alice"}'
curl -s -X PATCH localhost:8000/api/v1/runs/$RUN_ID/comments/$COMMENT_ID -H "$AUTH" \
  -H 'content-type: application/json' -d '{"resolved": true}'
```

Send `parent_id` to reply, or `anchor` to pin the comment, for example
`{"kind": "resource", "address": "aws_nat_gateway.main"}`.

## The audit page

**Audit** answers "who did what, and when". Every change made in Stackd is there: applies confirmed,
settings changed, members added, tokens revoked. An event is written together with the change it
describes and cannot be edited. Only **instance admins** see the page.

Filter by actor, action, target and dates. Good to know:

- filtering on an environment also shows the events of its runs;
- sign-ins are hidden until you tick **Show sign-ins**;
- **Load older events** goes further back;
- **Export CSV** downloads the events that match the filters.

```bash
curl -s "localhost:8000/api/v1/audit?action=run.confirmed&limit=50" -H "$AUTH" | jq
curl -s "localhost:8000/api/v1/audit/export?target_kind=environment&target_id=$ENV_ID" \
  -H "$AUTH" -o audit.csv
```

Both take `actor`, `action`, `target_kind`, `target_id`, `from_` and `to`. An instance can purge old events
(`AUDIT_RETENTION_DAYS`, 730 days by default): export what you must keep longer.

## Command palette

Press <kbd>⌘K</kbd> or <kbd>Ctrl</kbd>+<kbd>K</kbd>, or click **Search**, then type a few letters of a stack,
an environment or a page. You can also paste a run ID, switch to another space, change the theme or copy
the link to the current page. The palette never changes a run or a setting.

## Keyboard shortcuts

Press <kbd>?</kbd> to see this list in the app.

| Keys | Where | Action |
|---|---|---|
| <kbd>⌘K</kbd> / <kbd>Ctrl</kbd>+<kbd>K</kbd> | everywhere | command palette |
| <kbd>g</kbd> then <kbd>o</kbd>, <kbd>q</kbd>, <kbd>g</kbd> or <kbd>a</kbd> | everywhere | go to Overview, Queue, Graph or Audit |
| <kbd>/</kbd> | lists, run page | go to the filter or the search field |
| <kbd>j</kbd> <kbd>k</kbd>, <kbd>h</kbd> <kbd>l</kbd> | Overview | move in the lists and the matrix |
| <kbd>]</kbd> <kbd>[</kbd> | run page | next or previous run that needs you |
| <kbd>1</kbd> to <kbd>5</kbd> | run page | open a tab |
| <kbd>c</kbd> | run page | confirm |
| <kbd>Shift</kbd>+<kbd>D</kbd>, <kbd>Shift</kbd>+<kbd>X</kbd> | run page | discard, cancel |
| <kbd>f</kbd> <kbd>t</kbd> <kbd>w</kbd> <kbd>e</kbd> | logs | full screen, timestamps, wrap, first error |

A shortcut presses the button for you: it does nothing when you may not use that button, and a
confirmation that the button asks for is still asked. Single-key shortcuts do nothing while you type.

## Preferences

**Settings → Preferences** sets the theme (**Follow the system**, **Dark** or **Light**) and turns
**Single-key shortcuts** on or off. The choice lasts until you reload the page or close the tab: Stackd
stores nothing in your browser.

## See also

- [Runs & approvals](runs-and-approvals.md) · [Roles, tiers & spaces](access.md)
- [Notifications](notifications.md#in-app-notifications) — what the bell shows
- [SPECS §6 and §16](../SPECS.md)
