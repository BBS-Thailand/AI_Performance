# Teams messages in the AI chat

Users explain causes, delays and decisions in Microsoft Teams ("Customer F moved the June PO to August"). The C-01 AI chat
can read those messages and set them beside the financial figures, naming chat, sender and date.

```
Microsoft Teams chats / channels
   │  Microsoft Graph (notebook 05_load_teams_chats, PySpark; only new or edited messages after the first run)
   ▼
lh_aims tables: teams_message (one row per message or channel reply), teams_conversation (one row per chat or channel),
                teams_sync_state (where each chat was read up to)
   │  tables added to the sm_aims semantic model (Direct Lake)
   ▼
App (live-data.js, AI analysis mode) loads them after start → AI chat tool get_teams_messages
```

## Setup

1. **Entra app registration** (once): single tenant, *Allow public client flows* = Yes, redirect URI `http://localhost`
   under *Mobile and desktop applications*, delegated Graph permissions `User.Read` + `Chat.Read`, admin consent.
   Details and the app-only option are in the first cell of the notebook.
   - The redirect `https://login.microsoftonline.com/common/oauth2/nativeclient` no longer works in a normal browser
     (it shows a phishing warning or sends the user to `/common/wrongplace` without the code), so the notebook uses
     `http://localhost:53682`: after signing in, the browser says it cannot reach the page and the user copies that address.
   - Device-code sign-in is blocked while the tenant uses *security defaults*, so browser sign-in is the default.
2. **Notebook.** Import `fabric/notebooks/05_load_teams_chats.ipynb`, language **PySpark**, attach lh_aims as default
   Lakehouse, fill in `TENANT_ID`, `CLIENT_ID` and a chat filter (`CHAT_TYPES`, `CHAT_TOPIC_KEYWORDS` or `CHAT_IDS`),
   keep `DRY_RUN = True`, Run all. It stops at *Sign in – step 2*: open the link printed by step 1, sign in, copy the
   address of the "can't reach this page" tab into `REDIRECTED_URL`, run that cell and the ones below. Then
   `DRY_RUN = False`. Later runs read only new and edited messages.
3. **Semantic model.** Re-run notebook 02 (it adds `teams_message` and `teams_conversation` when the tables exist, and
   replaces the model), or add the two tables alone with these two cells in a new notebook attached to lh_aims
   (`%pip` must be in the first cell):
   ```python
   %pip install -q semantic-link-labs
   ```
   ```python
   import sempy.fabric as fabric
   import sempy_labs
   from sempy_labs.tom import connect_semantic_model
   TABLES = {
       "teams_message": [("message_key", "String"), ("conversation_id", "String"), ("conversation_type", "String"),
           ("message_id", "String"), ("reply_to_id", "String"), ("message_type", "String"), ("created_at", "DateTime"),
           ("last_modified_at", "DateTime"), ("last_edited_at", "DateTime"), ("is_deleted", "Boolean"),
           ("deleted_at", "DateTime"), ("from_name", "String"), ("body_text", "String"), ("mentions", "String"),
           ("attachment_count", "Int64"), ("attachment_names", "String"), ("attachment_urls", "String"),
           ("web_url", "String"), ("loaded_at", "DateTime")],
       "teams_conversation": [("conversation_id", "String"), ("conversation_type", "String"), ("label", "String"),
           ("topic", "String"), ("team_name", "String"), ("channel_name", "String"), ("member_names", "String"),
           ("member_count", "Int64"), ("created_at", "DateTime"), ("last_updated_at", "DateTime"),
           ("web_url", "String"), ("loaded_at", "DateTime")],
   }
   with connect_semantic_model(dataset="sm_aims", readonly=False) as tom:
       # Same Lakehouse connection as fact_financial (in sm_aims it is named DL_Lakehouse, not DatabaseQuery)
       ref = next(iter(tom.model.Tables["fact_financial"].Partitions)).Source
       expr, schema = ref.ExpressionSource.Name, ref.SchemaName
       for table, cols in TABLES.items():
           # The library saves on exit even after an error, so remove a half-added table first
           if any(t.Name == table for t in tom.model.Tables):
               tom.model.Tables.Remove(tom.model.Tables[table])
           tom.add_table(name=table)
           tom.add_entity_partition(table_name=table, entity_name=table, expression=expr, schema_name=schema or None)
           for name, dtype in cols:
               tom.add_data_column(table_name=table, column_name=name, source_column=name, data_type=dtype)
   sempy_labs.refresh_semantic_model(dataset="sm_aims")   # waits until the refresh is done
   for table in TABLES:                                    # check: both tables answer
       display(fabric.evaluate_dax("sm_aims", f"EVALUATE ROW(\"table\", \"{table}\", \"rows\", COUNTROWS('{table}'))"))
   ```
4. **Deploy the app** (merge to `main`), open it on Fabric and choose **AI analysis**. Locally, on GitHub Pages and in
   the *Simulated* mode the chat uses the simulated messages in `mockup/data/mock-teams.js`.

## The chat tool

`get_teams_messages({ query?, chat?, sender?, since?, until? })` returns up to 25 messages (8,000 characters) that best
match the key words, oldest first, with chat, sender, UTC time, edited flag, mentions and attachment names, plus the list
of chats. With no match it returns the newest messages. Deleted messages are never returned; edited messages come in
their latest version. Prompt rule 8 tells the model that a message is a statement by a person, not a verified figure: it
names sender and date, keeps it apart from the financial figures and, when messages disagree, uses the later one. The
sources line shows `Teams: <chat>`.

Key words match parts of the text (Thai, Japanese and English work; Thai vowel and tone marks are kept in the key words).
The same fix applies to `get_company_documents`, whose search split Thai words at those marks before.

## Privacy

Teams chats are personal data (PDPA). Everyone who can read lh_aims or sm_aims, or use the app, can read the loaded
messages through the chat, and the messages the tool returns are sent to Claude with the question. Load only chats whose
members agreed (the notebook filters by chat type, chat name or member, or chat id), and decide how long to keep them.
Delegated sign-in reads only the signed-in person's chats; app-only `Chat.Read.All` could read every chat in the tenant
and needs approval first.

## Limits

- Keyword matching, not semantic search: fine for a few chats; for many, move the search to an index (Azure AI Search)
  and keep the same tool.
- Loaded only in the AI analysis mode on Fabric, like the company documents.
- Delegated sign-in needs a person; a scheduled run needs app-only access (see the notebook).
- In delegated mode a chat with no new activity is skipped, so an edit or delete in a quiet chat is picked up at the
  chat's next message.
