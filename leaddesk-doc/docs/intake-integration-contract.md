# LeadDesk Intake Integration Contract

This is what any tool (including the custom feedback loop tool) needs to provide so LeadDesk can pull its items and convert them into tickets elsewhere (Jira, ClickUp, or another tool). A tool can use **push**, **pull**, or both, and can optionally receive **status callbacks**.

In LeadDesk, create an integration of type **Custom Tool / REST**, enable **Intake source**, and use the **Inbound Webhook URL** shown on the integration card.

## 1. Canonical item format

Every item uses this JSON shape. Only `id` and `title` are required.

```json
{
  "id": "42",
  "key": "FB-42",
  "url": "https://feedback.example.com/items/42",
  "title": "Checkout button unresponsive",
  "description": "Clicking Pay does nothing on Safari 17.",
  "type": "bug",
  "priority": "high",
  "status": "open",
  "reporter": { "name": "Dana Client", "email": "dana@example.com" },
  "labels": ["checkout", "web"],
  "attachments": [{ "name": "screenshot.png", "url": "https://cdn.example.com/s.png" }],
  "createdAt": "2026-01-02T10:00:00Z",
  "updatedAt": "2026-01-03T10:00:00Z"
}
```

| Field | Notes |
| --- | --- |
| `id` | Stable unique id in the source tool. Re-sending the same id updates the item instead of duplicating it. |
| `key` | Optional human key, shown in LeadDesk and in the created ticket. |
| `url` | Link back to the item. Embedded in the created ticket as a remote link / "Source:" line. |
| `type` | `bug`, `defect`, `feedback`, `suggestion`, `story`, `task` and similar are normalized to BUG / FEEDBACK / STORY / TASK. |
| `priority` | `urgent`, `critical`, `blocker`, `highest`, `high`, `medium`, `low`, `minor`, `trivial` and similar are normalized. |
| `attachments[].url` | Must be reachable by the people who open the ticket. |

If your tool uses different field names, you do not need to change it. Provide a field mapping instead (section 3).

## 2. Push (recommended: real time)

`POST {Inbound Webhook URL}` with a single item, an array, or `{ "items": [ ... ] }`.

Authentication is mandatory. Send the integration's webhook secret (shown in the integration's edit dialog) in one of these ways:

- `X-LeadDesk-Signature: <hex HMAC-SHA256 of the raw request body, key = webhook secret>` (preferred), or
- `X-Webhook-Secret: <webhook secret>`.

Responses: `200` with `{ "status": "SUCCESS", ... }`; `400` with a message on an invalid signature or payload. Retries are safe because items are upserted by `id`.

Send a push on item create and on every update (status, priority, description changes).

## 3. Pull (scheduled, every ~10 minutes, or the Sync button)

Expose a read endpoint that returns the canonical format (an array, or an object whose array is at a known path). In the integration's **Connector settings (JSON)**:

```json
{
  "source": {
    "url": "https://feedback.example.com/api/items",
    "method": "GET",
    "itemsPath": "data",
    "sinceParam": "updated_since",
    "query": { "status": "open" },
    "mapping": {
      "externalId": "id",
      "title": "title",
      "description": "body",
      "priority": "severity",
      "itemType": "category",
      "reporterEmail": "user.email",
      "updatedAt": "updated_at",
      "valueMaps": { "priority": { "S1": "critical", "S2": "high" } },
      "defaultItemType": "FEEDBACK"
    }
  }
}
```

- `itemsPath`: dot path to the array in the response. Omit if the response is the array.
- `sinceParam`: if set, LeadDesk sends the last sync time (ISO 8601) in this query parameter so only changed items are returned. Please support it, otherwise every sync returns everything.
- `mapping`: dot paths into your JSON (`user.email`, `labels[0]`). Omit to use the canonical names.
- Outbound auth is set on the integration (Bearer token, custom header, or Basic) and uses the integration's API token.
- Endpoints must be public http(s) hosts. Private or loopback hosts are blocked unless an admin sets `INTAKE_ALLOW_PRIVATE_HOSTS=true`.

## 4. Optional status callback

When an item is converted, and later whenever the ticket status changes, LeadDesk can call your tool so users see the ticket there too. Add to Connector settings:

```json
{ "statusCallback": { "url": "https://feedback.example.com/api/leaddesk", "headers": { "X-Source": "leaddesk" } } }
```

LeadDesk sends `POST` with:

```json
{
  "event": "converted",
  "item": { "id": "42", "key": "FB-42" },
  "ticket": { "key": "ENG-1234", "url": "https://acme.atlassian.net/browse/ENG-1234", "status": "To Do", "project": "ENG", "sprint": "Sprint 42" },
  "sentAt": "2026-01-04T09:30:00Z"
}
```

`event` is `converted` or `status_changed`. The body is signed with `X-LeadDesk-Signature` (HMAC-SHA256 hex, key = the integration's webhook secret). Respond with any 2xx. Failures are logged and do not block conversion.

## 5. Using other tools as sources or targets

| Tool | As source | As target |
| --- | --- | --- |
| Jira | Enable "Intake source"; the JQL filter selects issues. Pull runs on a schedule; Jira webhooks also work. | Enable "Ticket target". Project, issue type, board and sprint (active, next, or a chosen sprint) are chosen at conversion. |
| ClickUp | Enable "Intake source" and list the ClickUp list IDs to pull. | Enable "Ticket target"; the ClickUp list is chosen at conversion. |
| Custom / REST | Push or pull as above. | Define `target` in Connector settings (create URL, JSON body template with placeholders such as `{{title}}`, and the response path of the created key). |

Jira connections are opt-in for intake, so the existing Jira task sync is unaffected.

### Guided conversion to Jira (Cloud and Data Center)

Converting an item opens a step-by-step wizard. A lead accepts or skips each step, and **nothing is sent to Jira until the Review step is confirmed**. Duplicate detection only shows candidates; the lead decides.

| Step | What it does | If skipped |
| --- | --- | --- |
| Destination | Target site, saved profile, project, issue type, extra labels. | Required. |
| Duplicates | Read-only search for similar tickets (text similarity, plus any ticket that mentions the item's key). For each candidate the lead picks **Link to this issue instead**, **Not a duplicate**, or **Create new and relate it** (with an issue link type). | No duplicate check; a new ticket is created. |
| Ticket fields | Fields from the project and issue type create screen: required fields must be filled; standard fields (priority, assignee, components, versions, due date, parent or epic, and similar) and custom fields of supported types. Unsupported types are shown as "complete in Jira". | Only the defaults are sent. Not possible while required fields are empty. |
| Sprint | Backlog, active, next or a chosen sprint. | Backlog. |
| Attachments | Per file: upload to the ticket, link only (default), or leave out. | Files are listed as links in the description, as before. |
| Comment | Editable text posted on the ticket. | No comment. |
| Status sync | Two switches: keep the ticket status in sync in LeadDesk, and notify the source tool (the status callback above). | Both off for this ticket. |
| Review | Summary of every choice. Creating the ticket happens here. | Not skippable. |

After creation the result shows each optional step (attachments, issue link, comment) with its own outcome and a Retry for the ones that failed. A failed optional step never undoes the ticket.

Choosing **Link to this issue instead** creates no ticket. LeadDesk links the item to the existing issue, optionally adds a link back to the original item, and optionally posts the comment.

On a converted item, **Manage** opens a panel to refresh the status, read and add comments, move the ticket through its workflow (including screens that ask for fields such as a resolution), upload attachments, and change the sync switches. Several items can be converted at once from the list; shared settings apply to all, duplicate decisions are per item, and tickets are created one at a time after a final review.

**Cloud and Data Center.** LeadDesk detects which one a site is from `serverInfo`, caches the result for an hour, and adapts the API version, text format, user references and search endpoints. In the connection settings, *Jira deployment* can force `Cloud` or `Data Center / Server` if detection is wrong; *Test* reports the detected flavor and version. Data Center uses a personal access token with no account email; Cloud uses email plus API token.

Every write is recorded in the audit log (`INTAKE_ITEM_CONVERTED`, `INTAKE_ITEM_LINKED`, `INTAKE_LINK_COMMENT_ADDED`, `INTAKE_LINK_TRANSITIONED`, `INTAKE_LINK_ATTACHMENTS_UPLOADED`, and sync setting changes). Attachment downloads send the source tool's credentials only to that tool's own host, and only for files stored on the intake item.

## 6. Generic target example

```json
{
  "target": {
    "createUrl": "https://tracker.example.com/api/tickets",
    "bodyTemplate": {
      "title": "{{title}}",
      "body": "{{description}}\n\nSource: {{sourceLink}}",
      "labels": "{{labels}}",
      "project": "{{projectKey}}"
    },
    "keyPath": "data.id",
    "urlPath": "data.url",
    "statusUrl": "https://tracker.example.com/api/tickets/{{key}}",
    "statusPath": "data.status"
  }
}
```

Available placeholders: `title`, `description`, `itemType`, `priority`, `labels`, `sourceName`, `sourceKey`, `sourceLink`, `reporterName`, `reporterEmail`, `projectKey`, `issueType`.

## 7. Checklist for the feedback tool team

1. Expose items in the canonical format (push and/or pull) with a stable `id` and `updatedAt`.
2. Support the `since` query parameter on the pull endpoint.
3. Sign push requests with the webhook secret.
4. Include a `url` that opens the item in your tool.
5. Optionally accept the status callback at an endpoint you choose.
