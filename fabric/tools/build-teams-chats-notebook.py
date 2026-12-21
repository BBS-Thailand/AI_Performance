"""Builds fabric/notebooks/05_load_teams_chats.ipynb from fabric/notebooks/teams_graph_core.py plus notebook-only cells.

Run from the repo root:  python fabric/tools/build-teams-chats-notebook.py
Edit teams_graph_core.py (one "# %% [cell]" block = one notebook cell), never the generated notebook.
"""
import json
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parents[2]
CORE = (ROOT / "fabric" / "notebooks" / "teams_graph_core.py").read_text(encoding="utf-8")
blocks = re.split(r"^# %% \[cell\] (.+)$", CORE, flags=re.M)[1:]
core_cells = [(blocks[i].strip(), blocks[i + 1].strip("\n")) for i in range(0, len(blocks), 2)]

INTRO = r"""# 05_load_teams_chats — Teams chats → lh_aims (POC)

Reads Microsoft Teams **chats** (1:1, group, meeting) and, optionally, **channels** through Microsoft Graph and writes them to Delta tables in the default lakehouse.

| Table | One row per | Key |
|---|---|---|
| `teams_conversation` | chat or channel (label, type, members, link) | `conversation_id` |
| `teams_message` | message or channel reply (clean text, sender, mentions, attachment names/links, deleted flag) | `message_key` = conversation id + message id |
| `teams_sync_state` | sync point (per chat, per user or per channel) | `state_key` |

Re-running is safe: rows are MERGEd by key, and each run only asks Graph for messages that are new or changed since the last run.
Run it as a **PySpark** notebook with **lh_aims** as the default lakehouse. (The code also has a pure-Python path with the
`deltalake` package, but writing to `/lakehouse/default/Tables` failed in Fabric with `OSError ... Unable to rename file`, so
use PySpark until that path writes through the OneLake abfss URL instead.)

The AI chat (C-01) reads `teams_message` and `teams_conversation` through the sm_aims semantic model with the tool
`get_teams_messages`; see `docs/teams-chats.md`.

## Two ways to sign in (`AUTH_MODE`)

| | `delegated` (start here) | `app` (for schedules) |
|---|---|---|
| Who signs in | You, in the browser: open a link, sign in, paste the address back (works with security defaults) | Nobody; app ID + secret from Key Vault |
| Which chats | Only chats **you** are in | Chats of the users in `APP_USERS` |
| Graph permission | `Chat.Read` (delegated) | `Chat.Read.All` (application) — can read **every** chat in the tenant |
| Approval | Usually none; admin consent if the tenant blocks user consent | Admin consent + management/PDPA approval |
| Can be scheduled | No | Yes |

## Setup (once)
1. **Entra admin center → App registrations → New registration**: e.g. `APEX Teams Reader`, single tenant. Copy the *Application (client) ID* and *Directory (tenant) ID* into the parameters cell.
2. **Authentication** → *Settings*: **Allow public client flows = Yes**. Then *Redirect URI configuration* → **Add redirect URI** → **Mobile and desktop applications** → `http://localhost` (needed for browser sign-in).
3. **API permissions → Microsoft Graph**
   - Delegated: `User.Read`, `Chat.Read`. For channels add `ChannelMessage.Read.All`, `Team.ReadBasic.All`, `Channel.ReadBasic.All` (these need admin consent).
   - App mode only — Application: `Chat.Read.All` (+ the three channel permissions above as Application), then **Grant admin consent**.
4. App mode only: **Certificates & secrets → New client secret**, save it in Key Vault `bbsapexdev`, and put the secret name in `CLIENT_SECRET_NAME`.
5. In this notebook: attach **lh_aims** as the default lakehouse and check the language says **PySpark (Python)**.

## Run
1. First time: keep `DRY_RUN = True` and *Run all*. It stops at **Sign in – step 2**: open the link printed by step 1, sign in; the browser then says it can't reach the page (expected), copy that page's address (`http://localhost:53682/?code=...`), paste it into `REDIRECTED_URL`, then run that cell and the cells below. You get counts without writing anything.
2. Then `DRY_RUN = False` and run again. Later runs pick up only new and edited messages.
3. After changing `CHAT_TYPES`, `CHAT_TOPIC_KEYWORDS`, `CHAT_IDS` or `LOOKBACK_DAYS`, set `RESET_STATE = True` for one run.

**Limits:** app mode and channels use Graph delta queries, which go back at most ~8 months. Files and images are stored as names/links only, not their content. In delegated mode a chat is skipped when Teams reports no activity since the last run, so an edit to an old message in a quiet chat is picked up at the chat's next activity."""

PIP = "%pip install -q msal"

PARAMS = r'''# Parameters (this is the parameters cell: a pipeline can override these values)
AUTH_MODE = "delegated"          # "delegated" = sign in as yourself | "app" = app-only (schedules)
SIGN_IN_METHOD = "browser"       # delegated only: "browser" (paste the address back) | "device_code" (blocked by security defaults)
TENANT_ID = "<tenant-id>"        # Entra ID → Overview → Directory (tenant) ID
CLIENT_ID = "<app-client-id>"    # App registration → Application (client) ID

# App mode only
KEY_VAULT_URL = "https://bbsapexdev.vault.azure.net/"
CLIENT_SECRET_NAME = "<graph-client-secret-name>"
APP_USERS = []                   # whose chats to read, e.g. ["name@bbs.co.th"]

# What to load
LOAD_CHATS = True
CHAT_TYPES = ["oneOnOne", "group", "meeting"]
CHAT_TOPIC_KEYWORDS = []         # e.g. ["APEX"]: only chats whose topic or member names contain a keyword; [] = all
CHAT_IDS = []                    # optional allow-list of chat ids ("19:...@thread.v2"); [] = all
CHANNELS = []                    # Teams "Get link to channel" URLs, or {"team_id": ..., "channel_id": ...}
LOOKBACK_DAYS = 90               # how far back the first run goes; later runs are incremental
INCLUDE_SYSTEM_MESSAGES = False  # member added/removed, call started, etc.
KEEP_HTML = False                # also store the original HTML body

# Where to write
TABLE_PREFIX = "teams_"
TABLES_ROOT = "/lakehouse/default/Tables"   # pure-Python path only; PySpark writes to the default lakehouse with saveAsTable
DRY_RUN = True                   # True = read from Teams and show counts, write nothing
RESET_STATE = False              # True = ignore saved sync points for this run (reloads the LOOKBACK_DAYS window)'''

CONFIG = r'''# Check the parameters and build the config used by the code below
_missing = [n for n, v in {"TENANT_ID": TENANT_ID, "CLIENT_ID": CLIENT_ID}.items() if not v or v.startswith("<")]
if AUTH_MODE == "app":
    _missing += [n for n, v in {"CLIENT_SECRET_NAME": CLIENT_SECRET_NAME}.items() if not v or v.startswith("<")]
    if LOAD_CHATS and not APP_USERS:
        _missing.append("APP_USERS")
if _missing:
    raise ValueError(f"Fill in the parameters cell first: {', '.join(_missing)}")

CFG = dict(
    auth_mode=AUTH_MODE, sign_in_method=SIGN_IN_METHOD, tenant_id=TENANT_ID, client_id=CLIENT_ID,
    key_vault_url=KEY_VAULT_URL, client_secret_name=CLIENT_SECRET_NAME, app_users=APP_USERS,
    load_chats=LOAD_CHATS, chat_types=CHAT_TYPES, chat_topic_keywords=CHAT_TOPIC_KEYWORDS,
    chat_ids=CHAT_IDS, channels=CHANNELS, lookback_days=LOOKBACK_DAYS,
    include_system_messages=INCLUDE_SYSTEM_MESSAGES, keep_html=KEEP_HTML,
    table_prefix=TABLE_PREFIX, tables_root=TABLES_ROOT, dry_run=DRY_RUN, reset_state=RESET_STATE,
)
print({k: v for k, v in CFG.items() if k not in ("tenant_id", "client_id")})'''

SIGN1 = r'''# Sign in – step 1. Browser sign-in prints a link; device code / app mode sign in completely here.
CFG["channels"] = [parse_channel_link(c) if isinstance(c, str) else c for c in CFG["channels"]]
tokens = TokenProvider(CFG)
sign_in_link = tokens.start_sign_in()'''

SIGN2 = r'''# Sign in – step 2 (browser sign-in only). Paste the address of the "can't reach this page" tab between the quotes,
# then run this cell and the cells below. Running step 1 again makes a new link; the old address stops working.
REDIRECTED_URL = ""
tokens.finish_sign_in(REDIRECTED_URL)'''

RUN = r'''# Load from Teams and MERGE into the lakehouse
graph = Graph(tokens)
result = run(CFG, graph=graph)'''

CHECK = r'''# Latest messages (from this run in DRY_RUN, otherwise read back from the lakehouse)
import pandas as pd

if CFG["dry_run"]:
    msgs, convs = pd.DataFrame(result["messages"]), pd.DataFrame(result["conversations"])
else:
    msgs = pd.DataFrame(read_table(CFG, "message", MESSAGE_COLUMNS))
    convs = pd.DataFrame(read_table(CFG, "conversation", CONVERSATION_COLUMNS))

if msgs.empty:
    print("No messages in the window. Try a larger LOOKBACK_DAYS or check the chat filters.")
else:
    view = (msgs.merge(convs[["conversation_id", "label"]].drop_duplicates("conversation_id"),
                       on="conversation_id", how="left")
            .sort_values("created_at", ascending=False)
            [["created_at", "conversation_type", "label", "from_name", "body_text", "attachment_names", "is_deleted"]])
    print(f"{len(msgs)} messages in {msgs['conversation_id'].nunique()} conversations")
    print(msgs.groupby("conversation_type").size().to_string())
    display(view.head(30))'''

NEXT = r"""## Next
- **AI chat:** add the tables to sm_aims (re-run notebook 02, or the cell in `docs/teams-chats.md`), deploy the app, open it in
  *AI analysis* mode and ask, e.g. "Why is Customer F below budget?". The chat tool `get_teams_messages` names chat, sender and date.
- **Schedule:** needs `AUTH_MODE = "app"` and approval for `Chat.Read.All` (or a Teams app with resource-specific consent,
  which only sees chats where it is added).
- **Privacy:** chats are personal data under PDPA. Everyone who can read lh_aims or sm_aims, or use the app, can read the
  loaded messages; load only chats whose members agreed, and decide retention."""


_ids = iter(range(1, 1000))


def md(text):
    return {"cell_type": "markdown", "id": f"cell-{next(_ids):02d}", "metadata": {},
            "source": text.splitlines(keepends=True)}


def code(text, tags=None):
    meta = {}
    if tags:
        meta["tags"] = tags
    return {"cell_type": "code", "id": f"cell-{next(_ids):02d}", "execution_count": None, "metadata": meta, "outputs": [],
            "source": text.splitlines(keepends=True)}


cells = [md(INTRO), code(PIP), code(PARAMS, tags=["parameters"]), code(CONFIG),
         md("## Code (no changes needed below)")]
for title, body in core_cells:
    if title == "Run":
        cells.append(code(f"# {title}: load everything and MERGE into the lakehouse\n{body}"))
    else:
        cells.append(code(f"# {title}\n{body}"))
cells += [md("## Run"), code(SIGN1), code(SIGN2), code(RUN), code(CHECK), md(NEXT)]

nb = {
    "cells": cells,
    "metadata": {   # same as notebooks 03 and 04: PySpark
        "kernelspec": {"name": "synapse_pyspark", "display_name": "PySpark (Synapse)", "language": "Python"},
        "language_info": {"name": "python"},
    },
    "nbformat": 4,
    "nbformat_minor": 5,
}
out = ROOT / "fabric" / "notebooks" / "05_load_teams_chats.ipynb"
with open(out, "w", encoding="utf-8") as f:
    json.dump(nb, f, ensure_ascii=False, indent=1)
print(out, len(cells), "cells")
