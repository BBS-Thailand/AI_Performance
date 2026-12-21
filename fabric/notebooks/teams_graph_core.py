# %% [cell] Graph client and sign-in
import re
import time
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
from urllib.parse import quote, urlencode

import requests

GRAPH = "https://graph.microsoft.com/v1.0"
DELTA_MAX_DAYS = 240  # Graph delta queries return at most ~8 months of messages
# Redirect URI for browser sign-in. Register "http://localhost" on the app under
# Authentication > Redirect URI configuration > Mobile and desktop applications
# (Entra ignores the port for localhost). Nothing listens on this port, so the browser shows
# "can't reach this page" and the sign-in code stays in the address bar to copy.
# (The older .../oauth2/nativeclient page now redirects to /common/wrongplace and drops the code.)
BROWSER_REDIRECT = "http://localhost:53682"


class GraphError(RuntimeError):
    def __init__(self, status, url, body):
        self.status, self.url, self.body = status, url, body
        hint = ""
        if status == 403 and "Protected API" in body:
            hint = (" -> App-only access to this Teams API is a 'protected API'. "
                    "Check https://learn.microsoft.com/graph/teams-protected-apis, or use AUTH_MODE='delegated'.")
        elif status == 403:
            hint = " -> Permission missing or admin consent not granted for this app (see the setup cell)."
        elif status == 401:
            hint = " -> Token rejected. Check TENANT_ID / CLIENT_ID, or sign in again."
        elif status == 404:
            hint = " -> Not found, or the signed-in user/app cannot see it."
        super().__init__(f"Graph {status} on {url}: {body[:400]}{hint}")


class TokenProvider:
    """Gets Graph tokens with MSAL and refreshes them before they expire.

    delegated: you sign in (reads only your chats), either
               "browser"     - open a link, sign in, paste the address you land on (works with security defaults)
               "device_code" - enter a code at microsoft.com/devicelogin (blocked by security defaults)
    app:       client credentials (secret from Key Vault); reads the chats of APP_USERS.
    """

    def __init__(self, cfg):
        import msal
        self.cfg = cfg
        self.mode = cfg["auth_mode"]
        self.method = cfg.get("sign_in_method", "browser")
        if self.mode == "delegated" and self.method not in ("browser", "device_code"):
            raise ValueError("SIGN_IN_METHOD must be 'browser' or 'device_code'")
        self._flow = None
        authority = f"https://login.microsoftonline.com/{cfg['tenant_id']}"
        if self.mode == "delegated":
            self.scopes = ["User.Read", "Chat.Read"]
            if cfg.get("channels"):
                self.scopes += ["ChannelMessage.Read.All", "Team.ReadBasic.All", "Channel.ReadBasic.All"]
            self.app = msal.PublicClientApplication(cfg["client_id"], authority=authority)
        elif self.mode == "app":
            secret = cfg.get("client_secret") or _get_secret(cfg["key_vault_url"], cfg["client_secret_name"])
            self.scopes = ["https://graph.microsoft.com/.default"]
            self.app = msal.ConfidentialClientApplication(cfg["client_id"], authority=authority,
                                                          client_credential=secret)
        else:
            raise ValueError("AUTH_MODE must be 'delegated' or 'app'")
        self._token, self._expires = None, 0.0

    def start_sign_in(self):
        """Step 1. Browser sign-in: prints the link to open. Other methods: signs in completely."""
        if self.mode != "delegated" or self.method != "browser":
            self.sign_in()
            return None
        self._token = None
        import warnings
        with warnings.catch_warnings():
            # MSAL suggests response_mode=form_post; that cannot work when the address is pasted back by hand
            warnings.simplefilter("ignore", UserWarning)
            self._flow = self.app.initiate_auth_code_flow(self.scopes, redirect_uri=BROWSER_REDIRECT)
        print("1. Open this link in your browser and sign in with your BBS account:\n\n"
              f"{self._flow['auth_uri']}\n\n"
              "2. The browser then says it can't reach the page (localhost refused to connect).\n"
              "   That is expected. Copy the whole address from the address bar\n"
              f"   (it starts with {BROWSER_REDIRECT}/?code=).\n"
              "3. Paste it into REDIRECTED_URL in the next cell, then run that cell and the cells below\n"
              "   within about 10 minutes.", flush=True)
        return self._flow["auth_uri"]

    def finish_sign_in(self, redirected_url):
        """Step 2 (browser only): turn the pasted address into a token."""
        if self.mode != "delegated" or self.method != "browser":
            return  # already signed in by start_sign_in()
        if self._flow is None:
            raise RuntimeError("Run the sign-in step 1 cell first.")
        if not redirected_url or not redirected_url.strip():
            raise ValueError("Paste the address of the 'can't reach this page' tab into REDIRECTED_URL, "
                             "then run this cell again.")
        from urllib.parse import parse_qs, urlparse
        u = urlparse(redirected_url.strip())
        params = parse_qs(u.query) or parse_qs(u.fragment)
        auth_response = {k: v[0] for k, v in params.items()}
        if "error" in auth_response:
            raise RuntimeError(f"Sign-in failed: {auth_response.get('error_description') or auth_response['error']}")
        if "code" not in auth_response:
            raise ValueError("This address has no sign-in code. Copy the full address of the page you land on "
                             f"after signing in (it starts with {BROWSER_REDIRECT}/?code=). If you landed on "
                             "'wrongplace', register http://localhost as redirect URI and use the newest notebook.")
        try:
            result = self.app.acquire_token_by_auth_code_flow(self._flow, auth_response)
        except ValueError as e:  # MSAL raises this when the state does not match
            raise RuntimeError("This address belongs to an older sign-in link. Run step 1 again and use the "
                               "new link.") from e
        self._store(result)
        self._flow = None
        print("Signed in. The code in REDIRECTED_URL is single-use and now spent; you can clear it.")

    def sign_in(self):
        if self.mode == "delegated" and self.method == "browser":
            raise RuntimeError("Browser sign-in has two steps: start_sign_in(), then finish_sign_in(url).")
        if self.mode == "delegated":
            flow = self.app.initiate_device_flow(scopes=self.scopes)
            if "user_code" not in flow:
                raise RuntimeError(f"Could not start sign-in: {flow.get('error_description', flow)}")
            print(flow["message"], flush=True)  # "To sign in, use a web browser to open ... and enter the code ..."
            result = self.app.acquire_token_by_device_flow(flow)  # waits until you finish signing in
        else:
            result = self.app.acquire_token_for_client(scopes=self.scopes)
        self._store(result)

    def _store(self, result):
        if not result or "access_token" not in result:
            err = (result or {}).get("error_description") or (result or {}).get("error") or result
            raise RuntimeError(f"Sign-in failed: {err}")
        self._token = result["access_token"]
        self._expires = time.time() + int(result.get("expires_in", 3600))

    def get(self, force_refresh=False):
        if self._token and not force_refresh and time.time() < self._expires - 300:
            return self._token
        if self.mode == "delegated":
            accounts = self.app.get_accounts()
            result = self.app.acquire_token_silent(self.scopes, account=accounts[0],
                                                   force_refresh=force_refresh) if accounts else None
            if not result:
                if self.method == "browser":
                    raise RuntimeError("Sign-in expired or missing. Run the two sign-in cells again.")
                self.sign_in()
                return self._token
        else:
            result = self.app.acquire_token_for_client(scopes=self.scopes)
        self._store(result)
        return self._token


def _get_secret(vault_url, name):
    try:
        import notebookutils  # available in Fabric notebooks
    except ImportError as e:
        raise RuntimeError("notebookutils not found: run this in Fabric, or pass client_secret in the config") from e
    return notebookutils.credentials.getSecret(vault_url, name)


class Graph:
    """Small Microsoft Graph GET client: paging, throttling (429/503/504) and token refresh."""

    def __init__(self, tokens, session=None, max_retries=6, sleep=time.sleep):
        self.tokens = tokens
        self.session = session or requests.Session()
        self.max_retries = max_retries
        self.sleep = sleep
        self.calls = 0
        self.throttled = 0

    def get(self, url, params=None):
        full = url if url.startswith("http") else GRAPH + url
        if params:  # encode spaces as %20 (not '+') and keep OData '$' readable
            full += ("&" if "?" in full else "?") + urlencode(params, quote_via=quote, safe="$:,'")
        refreshed = False
        for attempt in range(self.max_retries + 1):
            r = self.session.get(full, timeout=60,
                                 headers={"Authorization": f"Bearer {self.tokens.get()}",
                                          "Accept": "application/json"})
            self.calls += 1
            if r.status_code in (429, 503, 504) and attempt < self.max_retries:
                self.throttled += 1
                wait = r.headers.get("Retry-After")
                self.sleep(float(wait) if wait else min(2 ** attempt, 60))
                continue
            if r.status_code == 401 and not refreshed:
                self.tokens.get(force_refresh=True)
                refreshed = True
                continue
            if r.status_code >= 400:
                raise GraphError(r.status_code, full, r.text)
            return r.json()
        raise GraphError(r.status_code, full, r.text)

    def pages(self, url, params=None):
        """Yields each page. Next links already carry the query, so params go on the first call only."""
        page = self.get(url, params)
        yield page
        while page.get("@odata.nextLink"):
            page = self.get(page["@odata.nextLink"])
            yield page

    def items(self, url, params=None):
        for page in self.pages(url, params):
            yield from page.get("value", [])


# %% [cell] Message text and row shapes
class _TeamsHtmlToText(HTMLParser):
    BLOCK = {"p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out = []

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag in self.BLOCK:
            self.out.append("\n")
        if tag == "li":
            self.out.append("- ")
        elif tag in ("emoji", "customemoji") and a.get("alt"):
            self.out.append(a["alt"])
        elif tag == "img":
            self.out.append("[image]")
        elif tag == "at":
            self.out.append("@")

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag):
        if tag in self.BLOCK and tag != "br":
            self.out.append("\n")

    def handle_data(self, data):
        self.out.append(data)


def html_to_text(content, content_type="html"):
    if not content:
        return ""
    if (content_type or "").lower() == "text":
        return content.strip()
    p = _TeamsHtmlToText()
    p.feed(content)
    p.close()
    text = "".join(p.out).replace("\xa0", " ")
    lines = [re.sub(r"[ \t]+", " ", ln).strip() for ln in text.split("\n")]
    text = "\n".join(lines)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def parse_dt(value):
    if not value:
        return None
    v = value.replace("Z", "+00:00")
    # Graph can send 7 fractional digits; Python accepts at most 6
    v = re.sub(r"(\.\d{6})\d+", r"\1", v)
    dt = datetime.fromisoformat(v)
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def iso(dt):
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


# Column lists drive both the Spark and the pyarrow schema.
CONVERSATION_COLUMNS = [
    ("conversation_id", "string"), ("conversation_type", "string"),  # oneOnOne / group / meeting / channel
    ("label", "string"), ("topic", "string"),
    ("team_id", "string"), ("team_name", "string"), ("channel_name", "string"),
    ("member_names", "string"), ("member_count", "long"),
    ("created_at", "timestamp"), ("last_updated_at", "timestamp"),
    ("web_url", "string"), ("source_user", "string"), ("loaded_at", "timestamp"),
]
MESSAGE_COLUMNS = [
    ("message_key", "string"), ("conversation_id", "string"), ("conversation_type", "string"),
    ("message_id", "string"), ("reply_to_id", "string"), ("message_type", "string"),
    ("created_at", "timestamp"), ("last_modified_at", "timestamp"), ("last_edited_at", "timestamp"),
    ("is_deleted", "boolean"), ("deleted_at", "timestamp"),
    ("from_user_id", "string"), ("from_name", "string"), ("from_kind", "string"),
    ("subject", "string"), ("importance", "string"), ("body_text", "string"), ("body_html", "string"),
    ("mentions", "string"), ("attachment_count", "long"), ("attachment_names", "string"),
    ("attachment_urls", "string"), ("reaction_count", "long"), ("web_url", "string"),
    ("source_user", "string"), ("loaded_at", "timestamp"),
]
STATE_COLUMNS = [
    ("state_key", "string"), ("watermark", "timestamp"), ("delta_link", "string"),
    ("messages_last_run", "long"), ("updated_at", "timestamp"),
]


def conversation_from_chat(c, source_user, loaded_at):
    members = c.get("members") or []
    names = sorted({m.get("displayName") for m in members if m.get("displayName")})
    label = c.get("topic") or ", ".join(names) or c["id"]
    return {
        "conversation_id": c["id"], "conversation_type": c.get("chatType"),
        "label": label, "topic": c.get("topic"),
        "team_id": None, "team_name": None, "channel_name": None,
        "member_names": "; ".join(names), "member_count": len(members),
        "created_at": parse_dt(c.get("createdDateTime")),
        "last_updated_at": parse_dt(c.get("lastUpdatedDateTime")),
        "web_url": c.get("webUrl"), "source_user": source_user, "loaded_at": loaded_at,
    }


def conversation_from_channel(team, channel, loaded_at, source_user):
    return {
        "conversation_id": channel["id"], "conversation_type": "channel",
        "label": f"{team.get('displayName')} / {channel.get('displayName')}",
        "topic": channel.get("description"),
        "team_id": team["id"], "team_name": team.get("displayName"),
        "channel_name": channel.get("displayName"),
        "member_names": None, "member_count": None,
        "created_at": parse_dt(channel.get("createdDateTime")), "last_updated_at": None,
        "web_url": channel.get("webUrl"), "source_user": source_user, "loaded_at": loaded_at,
    }


def message_row(m, conversation_id, conversation_type, source_user, loaded_at,
                member_names=None, keep_html=False):
    frm = m.get("from") or {}
    user = frm.get("user") or {}
    app = frm.get("application") or {}
    body = m.get("body") or {}
    atts = m.get("attachments") or []
    user_id = user.get("id")
    name = user.get("displayName") or (member_names or {}).get(user_id) or app.get("displayName")
    mentioned = [(x.get("mentioned") or {}).get("user") or {} for x in (m.get("mentions") or [])]
    return {
        "message_key": f"{conversation_id}|{m['id']}",
        "conversation_id": conversation_id, "conversation_type": conversation_type,
        "message_id": m["id"], "reply_to_id": m.get("replyToId"),
        "message_type": m.get("messageType"),
        "created_at": parse_dt(m.get("createdDateTime")),
        "last_modified_at": parse_dt(m.get("lastModifiedDateTime")),
        "last_edited_at": parse_dt(m.get("lastEditedDateTime")),
        "is_deleted": m.get("deletedDateTime") is not None,
        "deleted_at": parse_dt(m.get("deletedDateTime")),
        "from_user_id": user_id, "from_name": name,
        "from_kind": "user" if user else ("application" if app else None),
        "subject": m.get("subject"), "importance": m.get("importance"),
        "body_text": html_to_text(body.get("content"), body.get("contentType")),
        "body_html": body.get("content") if keep_html else None,
        "mentions": "; ".join(u.get("displayName") for u in mentioned if u.get("displayName")) or None,
        "attachment_count": len(atts),
        "attachment_names": "; ".join(a["name"] for a in atts if a.get("name")) or None,
        "attachment_urls": "; ".join(a["contentUrl"] for a in atts
                                     if a.get("contentUrl") and a.get("contentType") == "reference") or None,
        "reaction_count": len(m.get("reactions") or []),
        "web_url": m.get("webUrl"), "source_user": source_user, "loaded_at": loaded_at,
    }


# %% [cell] Lakehouse tables (Spark or pure Python)
def _spark():
    """The notebook's Spark session if this is a PySpark notebook, else None (Python notebook)."""
    return globals().get("spark")


def _spark_type(t):
    from pyspark.sql import types as T
    return {"string": T.StringType(), "timestamp": T.TimestampType(),
            "long": T.LongType(), "boolean": T.BooleanType()}[t]


def _arrow_schema(columns):
    import pyarrow as pa
    m = {"string": pa.string(), "timestamp": pa.timestamp("us", tz="UTC"),
         "long": pa.int64(), "boolean": pa.bool_()}
    return pa.schema([(n, m[t]) for n, t in columns])


def _dedupe(rows, keys):
    seen = {}
    for r in rows:  # last one wins
        seen[tuple(r[k] for k in keys)] = r
    return list(seen.values())


def _table_path(cfg, table):
    return f"{cfg['tables_root'].rstrip('/')}/{table}"


def _storage_options(cfg):
    if cfg["tables_root"].startswith("abfss://"):
        import notebookutils
        return {"bearer_token": notebookutils.credentials.getToken("storage"), "use_fabric_endpoint": "true"}
    return {"allow_unsafe_rename": "true"}  # needed for the /lakehouse/default mount


def read_table(cfg, table, columns):
    """All rows of a table as a list of dicts ([] if the table does not exist yet)."""
    name = cfg["table_prefix"] + table
    spark = _spark()
    if spark is not None:
        if not spark.catalog.tableExists(name):
            return []
        # collect() returns naive datetimes in the Python process's local time
        # (datetime.fromtimestamp); astimezone() reads naive values the same way.
        ts_cols = [c for c, t in columns if t == "timestamp"]
        rows = [r.asDict() for r in spark.table(name).collect()]
        for r in rows:
            for c in ts_cols:
                if r.get(c) is not None and r[c].tzinfo is None:
                    r[c] = r[c].astimezone(timezone.utc)
        return rows
    from deltalake import DeltaTable
    from deltalake.exceptions import TableNotFoundError
    try:
        dt = DeltaTable(_table_path(cfg, name), storage_options=_storage_options(cfg))
    except TableNotFoundError:
        return []
    return dt.to_pyarrow_table().to_pylist()


def upsert(cfg, table, rows, columns, keys):
    """MERGE rows into a Delta table (insert new keys, update existing ones). Creates the table on first use."""
    if not rows:
        return 0
    name = cfg["table_prefix"] + table
    cols = [c for c, _ in columns]
    rows = [{c: r.get(c) for c in cols} for r in _dedupe(rows, keys)]
    on = " AND ".join(f"t.{k} = s.{k}" for k in keys)
    spark = _spark()
    if spark is not None:
        from pyspark.sql import types as T
        schema = T.StructType([T.StructField(c, _spark_type(t), True) for c, t in columns])
        df = spark.createDataFrame([tuple(r[c] for c in cols) for r in rows], schema=schema)
        if not spark.catalog.tableExists(name):
            df.write.format("delta").saveAsTable(name)
        else:
            from delta.tables import DeltaTable
            (DeltaTable.forName(spark, name).alias("t").merge(df.alias("s"), on)
             .whenMatchedUpdateAll().whenNotMatchedInsertAll().execute())
        return len(rows)
    import pyarrow as pa
    from deltalake import DeltaTable, write_deltalake
    from deltalake.exceptions import TableNotFoundError
    data = pa.Table.from_pylist(rows, schema=_arrow_schema(columns))
    path, opts = _table_path(cfg, name), _storage_options(cfg)
    try:
        dt = DeltaTable(path, storage_options=opts)
    except TableNotFoundError:
        write_deltalake(path, data, mode="overwrite", storage_options=opts)
        return len(rows)
    (dt.merge(source=data, predicate=on, source_alias="s", target_alias="t")
     .when_matched_update_all().when_not_matched_insert_all().execute())
    return len(rows)


# %% [cell] Loaders: chats and channels
def _wanted_chat(conv, cfg):
    if conv["conversation_type"] not in cfg["chat_types"]:
        return False
    if cfg["chat_ids"] and conv["conversation_id"] not in cfg["chat_ids"]:
        return False
    kws = [k.lower() for k in cfg["chat_topic_keywords"]]
    if kws:
        hay = f"{conv['topic'] or ''} {conv['member_names'] or ''}".lower()
        return any(k in hay for k in kws)
    return True


def _keep(m, cfg):
    return cfg["include_system_messages"] or m.get("messageType") == "message"


def load_my_chats(g, cfg, state, now, log, who):
    """Delegated: the signed-in user's chats, one chat at a time, newer than the chat's watermark."""
    first_load_from = now - timedelta(days=cfg["lookback_days"])
    convs, msgs, new_state = [], [], []
    for c in g.items("/me/chats", {"$expand": "members", "$top": 50}):
        conv = conversation_from_chat(c, who, now)
        if not _wanted_chat(conv, cfg):
            continue
        convs.append(conv)
        key = f"chat:{c['id']}"
        wm = (state.get(key) or {}).get("watermark") or first_load_from
        if conv["last_updated_at"] and conv["last_updated_at"] <= wm:
            continue  # nothing new in this chat (saves one call per chat)
        names = {m.get("userId"): m.get("displayName") for m in c.get("members") or []}
        params = {"$top": 50, "$orderby": "lastModifiedDateTime desc",
                  "$filter": f"lastModifiedDateTime gt {iso(wm)} and lastModifiedDateTime lt {iso(now + timedelta(minutes=5))}"}
        newest, count = wm, 0
        try:
            for m in g.items(f"/chats/{c['id']}/messages", params):
                mod = parse_dt(m.get("lastModifiedDateTime"))
                if mod and mod <= wm:
                    break  # sorted newest first: the rest is already loaded
                newest = max(newest, mod or newest)
                if _keep(m, cfg):
                    msgs.append(message_row(m, c["id"], conv["conversation_type"], who, now,
                                            names, cfg["keep_html"]))
                    count += 1
        except GraphError as e:
            log(f"  ! skipped chat '{conv['label']}': {e}")
            continue  # watermark not moved, so the next run tries again
        new_state.append({"state_key": key, "watermark": newest, "delta_link": None,
                          "messages_last_run": count, "updated_at": now})
        if count:
            log(f"  {conv['conversation_type']:<9} {conv['label'][:60]}: {count} messages")
    return convs, msgs, new_state


def load_user_chats_app(g, cfg, state, now, log):
    """App-only: all chats of each user in APP_USERS via getAllMessages/delta (one delta link per user)."""
    first_load_from = now - timedelta(days=min(cfg["lookback_days"], DELTA_MAX_DAYS))
    convs, msgs, new_state = [], [], []
    for upn in cfg["app_users"]:
        chats = {}
        for c in g.items(f"/users/{upn}/chats", {"$expand": "members", "$top": 50}):
            conv = conversation_from_chat(c, upn, now)
            if _wanted_chat(conv, cfg):
                chats[c["id"]] = (conv, {m.get("userId"): m.get("displayName") for m in c.get("members") or []})
        convs += [v[0] for v in chats.values()]
        key = f"user:{upn.lower()}"
        st = state.get(key) or {}
        if st.get("delta_link"):
            url, params = st["delta_link"], None
        else:
            url = f"/users/{upn}/chats/getAllMessages/delta"
            params = {"$top": 50, "$filter": f"lastModifiedDateTime gt {iso(first_load_from)}"}
        newest, count, delta_link = st.get("watermark"), 0, None
        for page in g.pages(url, params):
            for m in page.get("value", []):
                chat_id = m.get("chatId")
                if chat_id not in chats or not _keep(m, cfg):
                    continue
                conv, names = chats[chat_id]
                msgs.append(message_row(m, chat_id, conv["conversation_type"], upn, now, names, cfg["keep_html"]))
                mod = parse_dt(m.get("lastModifiedDateTime"))
                newest = max(newest, mod) if newest and mod else (mod or newest)
                count += 1
            delta_link = page.get("@odata.deltaLink") or delta_link
        new_state.append({"state_key": key, "watermark": newest, "delta_link": delta_link,
                          "messages_last_run": count, "updated_at": now})
        log(f"  {upn}: {len(chats)} chats, {count} new/changed messages")
    return convs, msgs, new_state


def load_channels(g, cfg, state, now, log, who):
    """Channel posts and their replies via messages/delta (one delta link per channel)."""
    first_load_from = now - timedelta(days=min(cfg["lookback_days"], DELTA_MAX_DAYS))
    convs, msgs, new_state = [], [], []
    for ch in cfg["channels"]:
        team_id, channel_id = ch["team_id"], ch["channel_id"]
        team = g.get(f"/teams/{team_id}", {"$select": "id,displayName"})
        channel = g.get(f"/teams/{team_id}/channels/{channel_id}",
                        {"$select": "id,displayName,description,webUrl,createdDateTime"})
        conv = conversation_from_channel(team, channel, now, who)
        convs.append(conv)
        key = f"channel:{team_id}|{channel_id}"
        st = state.get(key) or {}
        if st.get("delta_link"):
            url, params = st["delta_link"], None
        else:
            url = f"/teams/{team_id}/channels/{channel_id}/messages/delta"
            params = {"$top": 50, "$expand": "replies",
                      "$filter": f"lastModifiedDateTime gt {iso(first_load_from)}"}
        newest, count, delta_link = st.get("watermark"), 0, None
        for page in g.pages(url, params):
            for m in page.get("value", []):
                replies = list(m.get("replies") or [])
                if m.get("replies@odata.nextLink"):
                    # more replies than fit in the expanded list: fetch them all
                    replies = list(g.items(f"/teams/{team_id}/channels/{channel_id}/messages/{m['id']}/replies",
                                           {"$top": 50}))
                for x in [m] + replies:
                    if not _keep(x, cfg):
                        continue
                    msgs.append(message_row(x, channel_id, "channel", who, now, None, cfg["keep_html"]))
                    mod = parse_dt(x.get("lastModifiedDateTime"))
                    newest = max(newest, mod) if newest and mod else (mod or newest)
                    count += 1
            delta_link = page.get("@odata.deltaLink") or delta_link
        new_state.append({"state_key": key, "watermark": newest, "delta_link": delta_link,
                          "messages_last_run": count, "updated_at": now})
        log(f"  channel   {conv['label'][:60]}: {count} new/changed messages")
    return convs, msgs, new_state


def parse_channel_link(link):
    """Teams 'Get link to channel' URL -> {"team_id", "channel_id"}.
    e.g. https://teams.microsoft.com/l/channel/19%3Aabc%40thread.tacv2/General?groupId=<team-id>&tenantId=<tenant-id>"""
    from urllib.parse import parse_qs, unquote, urlparse
    u = urlparse(link.strip())
    parts = u.path.split("/")
    q = {k.lower(): v for k, v in parse_qs(u.query).items()}
    if "channel" not in parts or "groupid" not in q:
        raise ValueError(f"Not a Teams channel link (use 'Get link to channel'): {link}")
    return {"team_id": q["groupid"][0], "channel_id": unquote(parts[parts.index("channel") + 1])}


# %% [cell] Run
def run(cfg, graph=None, log=print, now=None):
    """Load chats/channels and MERGE them into the lakehouse. Returns a summary dict."""
    started = time.time()
    now = now or datetime.now(timezone.utc)
    if graph is None:
        raise ValueError("Sign in first (sign-in cells), then call run(CFG, graph=Graph(tokens)).")
    state = {} if cfg["reset_state"] else {
        r["state_key"]: r for r in read_table(cfg, "sync_state", STATE_COLUMNS)}
    if cfg["auth_mode"] == "delegated":
        me = graph.get("/me", {"$select": "id,userPrincipalName,displayName"})
        who = me.get("userPrincipalName")
        log(f"Signed in as {me.get('displayName')} ({who})")
    else:
        who = f"app:{cfg['client_id']}"
    log(f"Mode: {cfg['auth_mode']} | first-load window: {cfg['lookback_days']} days | "
        f"known sync points: {len(state)}{' (RESET_STATE: ignored)' if cfg['reset_state'] else ''}")
    convs, msgs, new_state = [], [], []
    if cfg["load_chats"]:
        if cfg["auth_mode"] == "delegated":
            a, b, c = load_my_chats(graph, cfg, state, now, log, who)
        else:
            a, b, c = load_user_chats_app(graph, cfg, state, now, log)
        convs += a; msgs += b; new_state += c
    if cfg["channels"]:
        a, b, c = load_channels(graph, cfg, state, now, log, who)
        convs += a; msgs += b; new_state += c
    summary = {"conversations": len(convs), "messages": len(msgs), "graph_calls": graph.calls,
               "throttled": graph.throttled, "seconds": round(time.time() - started, 1),
               "dry_run": cfg["dry_run"]}
    if cfg["dry_run"]:
        log("DRY_RUN: nothing written.")
    else:
        # Data first, sync points last: if a write fails, the next run simply reloads the same window.
        upsert(cfg, "conversation", convs, CONVERSATION_COLUMNS, ["conversation_id"])
        upsert(cfg, "message", msgs, MESSAGE_COLUMNS, ["message_key"])
        upsert(cfg, "sync_state", new_state, STATE_COLUMNS, ["state_key"])
    log(f"Done: {summary}")
    return {"summary": summary, "conversations": convs, "messages": msgs, "state": new_state}
